import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { DataSource, EntityManager } from 'typeorm';
import type { UsuarioSesion } from '../auth/guards/sesion.guard';
import { auditar } from './comun';
import {
  FiltroEvidenciasDto,
  OcultarEvidenciaDto,
  SubirEvidenciaDto,
} from './dto/agronomia.dto';

/** Máximo de fotos visibles por tarea o por evento (lo exige también el trigger de la base). */
export const MAX_FOTOS = 5;
/**
 * v14 (acuerdo con Jordan, 30/11): si la actividad de Producción marcó plantas,
 * cada foto va con el registro de su planta y el máximo es este por planta, sin
 * tope por tarea. El mínimo sigue siendo por tarea.
 */
export const MAX_FOTOS_PLANTA = 2;
const MAX_BYTES = 5 * 1024 * 1024;
const LADO_MAYOR = 1600;
const LADO_MINIATURA = 320;
/** Rechaza imágenes con demasiados píxeles (bombas de descompresión). */
const MAX_PIXELES = 50_000_000;
const FORMATOS = ['jpeg', 'png', 'webp'];

type Db = EntityManager | DataSource;

/** Ficha de una foto tal como la devuelve la API. */
export interface Foto {
  id: number;
  uuid: string;
  tarea_id: number | null;
  registro_id: number | null;
  codigo_planta: string | null;
  afectacion_evento_id: number | null;
  usuario_id: number;
  ancho: number;
  alto: number;
  tamano_bytes: number;
  tomada_en: string | null;
  subida_en: string;
  oculta: boolean;
  motivo_ocultar: string | null;
  /** Cuenta para el mínimo y el máximo (visible y no es de un registro anulado). */
  cuenta: boolean;
  url: string;
  url_miniatura: string;
}

/** Fotos de una tarea de Producción: mínimo del tipo, cuántas cuentan y la lista. */
export interface EvidenciaTarea {
  fotos_minimas: number;
  fotos_visibles: number;
  fotos_faltantes: number;
  /** v14: la actividad marcó plantas; cada foto va con su registro y el máximo es por planta. */
  fotos_por_planta: boolean;
  /** Máximo de la tarea (5), o null si es por planta. */
  fotos_maximas: number | null;
  /** Máximo por planta (2) si fotos_por_planta; si no, null. */
  fotos_maximas_planta: number | null;
  fotos: Foto[];
}

const SIN_EVIDENCIA: EvidenciaTarea = {
  fotos_minimas: 0,
  fotos_visibles: 0,
  fotos_faltantes: 0,
  fotos_por_planta: false,
  fotos_maximas: MAX_FOTOS,
  fotos_maximas_planta: null,
  fotos: [],
};

const maximos = (porPlanta: boolean) => ({
  fotos_por_planta: porPlanta,
  fotos_maximas: porPlanta ? null : MAX_FOTOS,
  fotos_maximas_planta: porPlanta ? MAX_FOTOS_PLANTA : null,
});

const SELECT_FOTO = `
  SELECT f.id, f.uuid, f.tarea_id, f.registro_id, pl.codigo_planta, f.afectacion_evento_id, f.usuario_id,
         f.ancho, f.alto, f.tamano_bytes, f.tomada_en, f.subida_en, f.oculta, f.motivo_ocultar,
         (NOT f.oculta AND (rg.id IS NULL OR rg.estado::text <> 'ANULADO')) AS cuenta
    FROM evidencias_foto f
    LEFT JOIN registros rg ON rg.id = f.registro_id
    LEFT JOIN plantas pl ON pl.id = rg.planta_id`;

const conUrl = (f: Omit<Foto, 'url' | 'url_miniatura'>): Foto => ({
  ...f,
  url: `/agronomia/evidencias/${f.id}/archivo`,
  url_miniatura: `/agronomia/evidencias/${f.id}/archivo?tam=miniatura`,
});

/**
 * Fotos de evidencia (v13). El archivo va al disco del ERP (UPLOADS_DIR, por
 * defecto backend-agronomia/uploads) y la base guarda solo su ficha en
 * evidencias_foto. Mientras la base no tenga la v13, todo responde como si no
 * hubiera fotos y la subida devuelve 503.
 */
@Injectable()
export class EvidenciasService {
  private readonly raiz: string;

  constructor(
    private readonly db: DataSource,
    config: ConfigService,
  ) {
    this.raiz = path.resolve(
      config.get<string>('UPLOADS_DIR') ?? path.join(process.cwd(), 'uploads'),
    );
  }

  /** ¿La base tiene la v13? */
  async disponible(m: Db = this.db): Promise<boolean> {
    const [{ ok }] = await m.query(
      `SELECT to_regclass('public.evidencias_foto') IS NOT NULL AS ok`,
    );
    return ok as boolean;
  }

  private async exigirDisponible(m: Db = this.db) {
    if (!(await this.disponible(m))) {
      throw new ServiceUnavailableException(
        'La base de datos aún no tiene la versión 13 (fotos de evidencia): ejecute sql/gestion_agronomica.sql',
      );
    }
  }

  // ------------------------------------------------------------------ lectura

  /** Fotos, mínimo y faltantes de varias tareas a la vez (en Sanidad, las de sus eventos). */
  async deTareas(
    ids: number[],
    m: Db = this.db,
  ): Promise<Map<number, EvidenciaTarea>> {
    const mapa = new Map<number, EvidenciaTarea>();
    if (!ids.length) return mapa;
    if (!(await this.disponible(m))) {
      ids.forEach((id) => mapa.set(id, { ...SIN_EVIDENCIA, fotos: [] }));
      return mapa;
    }
    const sql = await this.conteoSql(m);
    const minimos: { id: number; minimo: number; tiene: number; por_planta: boolean }[] = await m.query(
      `SELECT t.id, ${sql.minimo} AS minimo, ${sql.tiene} AS tiene, ${sql.porPlanta} AS por_planta
         FROM tareas t JOIN tipos_tarea tt ON tt.id = t.tipo_tarea_id WHERE t.id = ANY($1)`,
      [ids],
    );
    type FilaFoto = Omit<Foto, 'url' | 'url_miniatura'> & { de_tarea: number };
    const fotos: FilaFoto[] = await m.query(
      `SELECT x.*, x.tarea_id AS de_tarea FROM (${SELECT_FOTO} WHERE f.tarea_id = ANY($1)) x
       ${sql.eventos
         ? `UNION ALL
            SELECT x.id, x.uuid, x.tarea_id, x.registro_id, x.codigo_planta, x.afectacion_evento_id, x.usuario_id,
                   x.ancho, x.alto, x.tamano_bytes, x.tomada_en, x.subida_en, x.oculta, x.motivo_ocultar,
                   (x.cuenta AND a.estado::text <> 'ANULADO') AS cuenta, a.tarea_id AS de_tarea
              FROM (${SELECT_FOTO}) x JOIN fito_afectaciones a ON a.id = x.afectacion_evento_id
             WHERE a.tarea_id = ANY($1)`
         : ''}
       ORDER BY de_tarea, subida_en, id`,
      [ids],
    );
    for (const { id, minimo, tiene, por_planta } of minimos) {
      const propias = fotos
        .filter((f) => f.de_tarea === id)
        .map(({ de_tarea: _, ...f }) => conUrl(f));
      const visibles = Number(tiene);
      mapa.set(id, {
        fotos_minimas: Number(minimo),
        fotos_visibles: visibles,
        fotos_faltantes: Math.max(minimo - visibles, 0),
        ...maximos(por_planta),
        fotos: propias,
      });
    }
    return mapa;
  }

  /**
   * Agrega fotos_minimas, fotos_visibles, fotos_faltantes, los máximos y fotos a
   * cada tarea; si la tarea trae registros[], a cada uno le pone `fotos` (las que
   * cuentan de esa planta), para que la app marque cuáles no tienen.
   */
  async adjuntarATareas<T extends { id: number; registros?: unknown }>(
    tareas: T[],
  ): Promise<(T & EvidenciaTarea)[]> {
    const mapa = await this.deTareas(tareas.map((t) => t.id));
    return tareas.map((t) => {
      const e = mapa.get(t.id) ?? { ...SIN_EVIDENCIA, fotos: [] };
      const porRegistro = new Map<number, number>();
      for (const f of e.fotos)
        if (f.cuenta && f.registro_id != null)
          porRegistro.set(f.registro_id, (porRegistro.get(f.registro_id) ?? 0) + 1);
      const registros = Array.isArray(t.registros)
        ? (t.registros as { id: number }[]).map((r) => ({ ...r, fotos: porRegistro.get(r.id) ?? 0 }))
        : t.registros;
      return { ...t, ...e, ...(registros !== undefined ? { registros } : {}) };
    });
  }

  /** Fotos de varios eventos de Sanidad (vacío si la base no tiene la v13). */
  async deEventos(ids: number[]): Promise<Map<number, Foto[]>> {
    const mapa = new Map<number, Foto[]>();
    if (!ids.length || !(await this.disponible())) return mapa;
    const fotos: Omit<Foto, 'url' | 'url_miniatura'>[] = await this.db.query(
      `${SELECT_FOTO} WHERE f.afectacion_evento_id = ANY($1) ORDER BY f.subida_en, f.id`,
      [ids],
    );
    for (const f of fotos) {
      const lista = mapa.get(f.afectacion_evento_id!) ?? [];
      lista.push(conUrl(f));
      mapa.set(f.afectacion_evento_id!, lista);
    }
    return mapa;
  }

  /** ¿La tarea tiene fotos? (para no borrarla al quitar a un estudiante de la actividad). */
  async tareasConFotos(ids: number[], m: Db = this.db): Promise<number[]> {
    if (!ids.length || !(await this.disponible(m))) return [];
    const filas: { tarea_id: number }[] = await m.query(
      `SELECT DISTINCT tarea_id FROM evidencias_foto WHERE tarea_id = ANY($1)`,
      [ids],
    );
    return filas.map((f) => f.tarea_id);
  }

  /** Mínimo y fotos que cuentan de una tarea (para finalizarla), y si se cuentan por planta. */
  async cuentaTarea(
    m: Db,
    tareaId: number,
  ): Promise<{ minimo: number; tiene: number; porPlanta: boolean } | null> {
    if (!(await this.disponible(m))) return null;
    const sql = await this.conteoSql(m);
    const [fila] = await m.query(
      `SELECT ${sql.minimo} AS minimo, ${sql.tiene} AS tiene, ${sql.porPlanta} AS por_planta
         FROM tareas t JOIN tipos_tarea tt ON tt.id = t.tipo_tarea_id WHERE t.id = $1`,
      [tareaId],
    );
    return fila
      ? { minimo: Number(fila.minimo), tiene: Number(fila.tiene), porPlanta: !!fila.por_planta }
      : null;
  }

  /**
   * Lanza el 422 acordado con Producción si a la tarea le faltan fotos. El mínimo
   * es por tarea; si la actividad marcó plantas, el 422 trae también las plantas
   * registradas que aún no tienen foto (plantas_sin_foto), solo como guía.
   */
  async exigirMinimo(m: Db, tareaId: number) {
    const c = await this.cuentaTarea(m, tareaId);
    if (c && c.tiene < c.minimo) {
      const sinFoto: { planta_id: number; codigo_planta: string; registro_id: number }[] = c.porPlanta
        ? await m.query(
            `SELECT rg.planta_id, pl.codigo_planta, rg.id AS registro_id
               FROM registros rg JOIN plantas pl ON pl.id = rg.planta_id
              WHERE rg.tarea_id = $1 AND rg.estado::text <> 'ANULADO'
                AND NOT EXISTS (SELECT 1 FROM evidencias_foto f WHERE f.registro_id = rg.id AND NOT f.oculta)
              ORDER BY pl.fila NULLS LAST, pl.columna, pl.codigo_planta`,
            [tareaId],
          )
        : [];
      throw new UnprocessableEntityException({
        message: 'Faltan fotos de evidencia',
        tarea_id: tareaId,
        tiene: c.tiene,
        minimo: c.minimo,
        fotos_por_planta: c.porPlanta,
        ...(c.porPlanta ? { plantas_sin_foto: sinFoto } : {}),
      });
    }
  }

  async listar(
    actor: UsuarioSesion,
    filtro: FiltroEvidenciasDto,
  ): Promise<Foto[]> {
    const destinos = [
      filtro.tarea_id,
      filtro.registro_id,
      filtro.afectacion_evento_id,
    ].filter((x) => x != null);
    if (destinos.length !== 1) {
      throw new BadRequestException(
        'Indique uno solo: tarea_id, registro_id o afectacion_evento_id',
      );
    }
    if (!(await this.disponible())) return [];
    if (filtro.registro_id != null) {
      const [rg] = await this.db.query(
        `SELECT tarea_id FROM registros WHERE id = $1`,
        [filtro.registro_id],
      );
      if (!rg) throw new NotFoundException('Registro no encontrado');
      await this.puedeVerTarea(actor, rg.tarea_id);
    } else if (filtro.tarea_id != null) {
      await this.puedeVerTarea(actor, filtro.tarea_id);
    } else {
      await this.puedeVerEvento(actor, filtro.afectacion_evento_id!);
    }
    const fotos: Omit<Foto, 'url' | 'url_miniatura'>[] = await this.db.query(
      `${SELECT_FOTO}
        WHERE ($1::int IS NULL OR f.tarea_id = $1) AND ($2::int IS NULL OR f.registro_id = $2)
          AND ($3::int IS NULL OR f.afectacion_evento_id = $3)
        ORDER BY f.subida_en, f.id`,
      [
        filtro.tarea_id ?? null,
        filtro.registro_id ?? null,
        filtro.afectacion_evento_id ?? null,
      ],
    );
    return fotos.map(conUrl);
  }

  /** Archivo de la foto o de su miniatura, comprobando quién la pide. */
  async archivo(
    actor: UsuarioSesion,
    id: number,
    miniatura: boolean,
  ): Promise<Buffer> {
    await this.exigirDisponible();
    const [f] = await this.db.query(
      `SELECT tarea_id, afectacion_evento_id, ruta, ruta_miniatura FROM evidencias_foto WHERE id = $1`,
      [id],
    );
    if (!f) throw new NotFoundException('Foto no encontrada');
    if (f.tarea_id) await this.puedeVerTarea(actor, f.tarea_id);
    else await this.puedeVerEvento(actor, f.afectacion_evento_id);
    try {
      return await readFile(
        this.rutaAbsoluta(miniatura ? f.ruta_miniatura : f.ruta),
      );
    } catch {
      throw new NotFoundException(
        'El archivo de la foto no está en el servidor',
      );
    }
  }

  /**
   * ¿Se pueden contar las fotos de Sanidad por tarea? Hace falta su tabla de
   * eventos con tarea_id (contrato v10). Sin ella, sus tareas no exigen fotos.
   */
  private async conEventos(m: Db = this.db): Promise<boolean> {
    const [{ ok }] = await m.query(
      `SELECT EXISTS (SELECT 1 FROM information_schema.columns
                       WHERE table_schema = 'public' AND table_name = 'fito_afectaciones'
                         AND column_name = 'tarea_id') AS ok`,
    );
    return ok as boolean;
  }

  /**
   * Mínimo y fotos que cuentan de la tarea `t` con tipo `tt` (expresiones SQL).
   * Producción: las fotos colgadas de la tarea. Sanidad: además, las de los
   * eventos que su app registró para esa tarea (fito_afectaciones.tarea_id), sin
   * contar las ocultas ni las de eventos anulados.
   */
  private async conteoSql(m: Db) {
    const eventos = await this.conEventos(m);
    const [{ v14 }] = await m.query(
      `SELECT to_regprocedure('public.fotos_por_planta_tarea(integer)') IS NOT NULL AS v14`,
    );
    return {
      // v14: sin la función en la base, todo sigue con el máximo por tarea.
      porPlanta: v14 ? `fotos_por_planta_tarea(t.id)` : `false`,
      minimo: eventos
        ? `tt.fotos_minimas`
        : `CASE WHEN tt.app_registro = 'PRODUCCION' THEN tt.fotos_minimas ELSE 0 END`,
      tiene: eventos
        ? `CASE WHEN tt.app_registro = 'PRODUCCION' THEN fotos_visibles_tarea(t.id)
                ELSE fotos_visibles_tarea(t.id) + (SELECT count(*)::int FROM evidencias_foto f
                        JOIN fito_afectaciones a ON a.id = f.afectacion_evento_id
                       WHERE a.tarea_id = t.id AND NOT f.oculta AND a.estado::text <> 'ANULADO') END`
        : `fotos_visibles_tarea(t.id)`,
      eventos,
    };
  }

  // ------------------------------------------------------------------ escritura

  /**
   * Sube una foto. Devuelve { creada, foto }: creada = false si ese uuid ya
   * estaba subido con el mismo archivo (la app reintentó; responde 200).
   */
  async subir(
    actor: UsuarioSesion,
    archivo: Express.Multer.File | undefined,
    dto: SubirEvidenciaDto,
  ) {
    await this.exigirDisponible();
    if (!archivo?.buffer?.length)
      throw new BadRequestException(
        'Falta el archivo de la foto (campo «archivo»)',
      );
    if (archivo.size > MAX_BYTES)
      throw new BadRequestException('La foto pesa más de 5 MB');
    const deProduccion =
      dto.tarea_id != null ||
      dto.registro_id != null ||
      dto.registro_uuid != null;
    const deSanidad = dto.afectacion_evento_id != null || dto.afectacion_evento_uuid != null;
    if (dto.afectacion_evento_id != null && dto.afectacion_evento_uuid != null) {
      throw new BadRequestException('Envíe afectacion_evento_id o afectacion_evento_uuid, no los dos');
    }
    if (deProduccion === deSanidad) {
      throw new BadRequestException(
        'Indique la tarea (tarea_id, registro_id o registro_uuid) o el evento de Sanidad (afectacion_evento_id o afectacion_evento_uuid), no ambos',
      );
    }
    if (dto.registro_id != null && dto.registro_uuid != null) {
      throw new BadRequestException(
        'Envíe registro_id o registro_uuid, no los dos',
      );
    }
    if ((dto.latitud == null) !== (dto.longitud == null)) {
      throw new BadRequestException(
        'Envíe latitud y longitud juntas, o ninguna',
      );
    }
    if (dto.tomada_en && Date.parse(dto.tomada_en) > Date.now() + 5 * 60_000) {
      throw new BadRequestException('tomada_en no puede ser futura');
    }
    const huella = createHash('sha256').update(archivo.buffer).digest('hex');

    // ¿Reintento? Mismo uuid y mismo archivo = la misma foto.
    const repetida = await this.porUuid(dto.uuid);
    if (repetida) {
      if (repetida.sha256 !== huella || repetida.usuario_id !== actor.sub) {
        throw new ConflictException('Ese uuid ya está usado por otra foto');
      }
      return { creada: false, foto: await this.ficha(repetida.id) };
    }

    // Destino: se comprueba antes de procesar la imagen para responder rápido.
    const destino = await this.resolverDestino(actor, dto);
    const imagen = await this.procesar(archivo.buffer);

    const mes = new Date()
      .toLocaleDateString('en-CA', { timeZone: 'America/Guayaquil' })
      .slice(0, 7);
    const ruta = `evidencias/${mes.replace('-', '/')}/${dto.uuid.toLowerCase()}.jpg`;
    const rutaMin = ruta.replace(/\.jpg$/, '_min.jpg');
    await mkdir(path.dirname(this.rutaAbsoluta(ruta)), { recursive: true });
    await writeFile(this.rutaAbsoluta(ruta), imagen.principal);
    await writeFile(this.rutaAbsoluta(rutaMin), imagen.miniatura);

    try {
      const id = await this.db.transaction(async (m) => {
        const [{ id: nuevo }] = await m.query(
          `INSERT INTO evidencias_foto (uuid, tarea_id, registro_id, afectacion_evento_id, usuario_id, ruta,
                                        ruta_miniatura, tamano_bytes, ancho, alto, sha256, tomada_en, latitud, longitud)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING id`,
          [
            dto.uuid,
            destino.tareaId,
            destino.registroId,
            destino.eventoId,
            actor.sub,
            ruta,
            rutaMin,
            imagen.principal.length,
            imagen.ancho,
            imagen.alto,
            huella,
            dto.tomada_en ?? null,
            dto.latitud ?? null,
            dto.longitud ?? null,
          ],
        );
        await auditar(m, actor, {
          tabla: 'evidencias_foto',
          accion: 'INSERT',
          registroId: nuevo,
          descripcion: destino.tareaId
            ? `Foto de evidencia de la tarea ${destino.tareaId}` +
              (destino.registroId ? ` (registro ${destino.registroId})` : '')
            : `Foto de evidencia del evento de Sanidad ${destino.eventoId}`,
        });
        return nuevo as number;
      });
      return { creada: true, foto: await this.ficha(id) };
    } catch (e) {
      await rm(this.rutaAbsoluta(ruta), { force: true });
      await rm(this.rutaAbsoluta(rutaMin), { force: true });
      const err = e as {
        driverError?: { code?: string; constraint?: string; message?: string };
      };
      const code = err.driverError?.code;
      // Dos subidas del mismo uuid a la vez: la otra ganó.
      if (
        code === '23505' &&
        err.driverError?.constraint === 'uq_evidencias_foto_uuid'
      ) {
        const otra = await this.porUuid(dto.uuid);
        if (otra && otra.sha256 === huella)
          return { creada: false, foto: await this.ficha(otra.id) };
        throw new ConflictException('Ese uuid ya está usado por otra foto');
      }
      if (code === '23514') {
        const msg = err.driverError?.message ?? '';
        if (msg.includes('máximo')) throw new UnprocessableEntityException(msg);
        if (msg.includes('marcó plantas')) throw new BadRequestException(msg);
        throw new ConflictException(
          msg || 'La foto no cumple las reglas de la base',
        );
      }
      throw e;
    }
  }

  /** Borra una foto propia mientras la tarea no esté finalizada (o el evento siga por revisar). */
  async borrar(actor: UsuarioSesion, id: number) {
    await this.exigirDisponible();
    const fila = await this.db.transaction(async (m) => {
      const [f] = await m.query(
        `SELECT f.id, f.usuario_id, f.tarea_id, f.afectacion_evento_id, f.ruta, f.ruta_miniatura, t.estado::text AS estado_tarea
           FROM evidencias_foto f LEFT JOIN tareas t ON t.id = f.tarea_id
          WHERE f.id = $1 FOR UPDATE OF f`,
        [id],
      );
      if (!f) throw new NotFoundException('Foto no encontrada');
      if (f.usuario_id !== actor.sub)
        throw new ForbiddenException('Solo quien subió la foto puede borrarla');
      if (f.tarea_id && f.estado_tarea === 'FINALIZADA') {
        throw new ConflictException(
          'La tarea ya está finalizada: la foto es parte del historial',
        );
      }
      if (f.afectacion_evento_id) {
        const [ev] = await m.query(
          `SELECT estado::text AS estado FROM fito_afectaciones WHERE id = $1`,
          [f.afectacion_evento_id],
        );
        if (ev && ev.estado !== 'REGISTRADO') {
          throw new ConflictException(
            'El evento ya fue revisado: la foto es parte del historial',
          );
        }
      }
      await m.query(`DELETE FROM evidencias_foto WHERE id = $1`, [id]);
      await auditar(m, actor, {
        tabla: 'evidencias_foto',
        accion: 'DELETE',
        registroId: id,
        descripcion: f.tarea_id
          ? `Foto de la tarea ${f.tarea_id} borrada por su autor`
          : `Foto del evento ${f.afectacion_evento_id} borrada por su autor`,
      });
      return f as { ruta: string; ruta_miniatura: string };
    });
    await rm(this.rutaAbsoluta(fila.ruta), { force: true });
    await rm(this.rutaAbsoluta(fila.ruta_miniatura), { force: true });
  }

  /**
   * El docente oculta (con motivo) o vuelve a mostrar una foto. Si al ocultarla
   * la tarea finalizada queda bajo el mínimo, vuelve a EN_PROCESO para que el
   * estudiante suba otra (como al anular un registro).
   */
  async ocultar(actor: UsuarioSesion, id: number, dto: OcultarEvidenciaDto) {
    await this.exigirDisponible();
    if (dto.oculta && !dto.motivo?.trim())
      throw new BadRequestException('Indique el motivo para ocultar la foto');
    await this.db.transaction(async (m) => {
      const [f] = await m.query(
        `SELECT id, oculta, tarea_id, afectacion_evento_id FROM evidencias_foto WHERE id = $1 FOR UPDATE`,
        [id],
      );
      if (!f) throw new NotFoundException('Foto no encontrada');
      if (f.oculta === dto.oculta) {
        throw new BadRequestException(
          dto.oculta ? 'La foto ya está oculta' : 'La foto ya está visible',
        );
      }
      try {
        await m.query(
          `UPDATE evidencias_foto SET oculta = $2, motivo_ocultar = $3, oculta_por = $4 WHERE id = $1`,
          [
            id,
            dto.oculta,
            dto.oculta ? dto.motivo!.trim() : null,
            dto.oculta ? actor.sub : null,
          ],
        );
      } catch (e) {
        if (
          (e as { driverError?: { code?: string } }).driverError?.code ===
          '23514'
        ) {
          const msg = (e as { driverError?: { message?: string } }).driverError?.message;
          throw new UnprocessableEntityException(
            `${msg ?? 'Ya hay demasiadas fotos visibles (máximo)'}: oculte otra primero`,
          );
        }
        throw e;
      }
      await auditar(m, actor, {
        tabla: 'evidencias_foto',
        accion: 'UPDATE',
        registroId: id,
        descripcion: dto.oculta
          ? `Foto ocultada. Motivo: ${dto.motivo!.trim()}`
          : 'Foto visible de nuevo',
      });
      // Tarea afectada: la de la foto o, en Sanidad, la del evento.
      let tareaId: number | null = f.tarea_id;
      if (!tareaId && f.afectacion_evento_id && (await this.conEventos(m))) {
        const [ev] = await m.query(`SELECT tarea_id FROM fito_afectaciones WHERE id = $1`, [
          f.afectacion_evento_id,
        ]);
        tareaId = ev?.tarea_id ?? null;
      }
      if (dto.oculta && tareaId) {
        const [t] = await m.query(
          `SELECT estado::text AS estado FROM tareas WHERE id = $1 FOR UPDATE`,
          [tareaId],
        );
        const c = await this.cuentaTarea(m, tareaId);
        if (t?.estado === 'FINALIZADA' && c && c.tiene < c.minimo) {
          await m.query(
            `UPDATE tareas SET estado = 'EN_PROCESO' WHERE id = $1`,
            [tareaId],
          );
          await auditar(m, actor, {
            tabla: 'tareas',
            accion: 'UPDATE',
            registroId: tareaId,
            descripcion: `Estado de la tarea: FINALIZADA → EN_PROCESO (foto ${id} ocultada, faltan fotos de evidencia)`,
          });
        }
      }
    });
    return this.ficha(id);
  }

  // ------------------------------------------------------------------ apoyo

  private async ficha(id: number): Promise<Foto> {
    const [f] = await this.db.query(`${SELECT_FOTO} WHERE f.id = $1`, [id]);
    return conUrl(f);
  }

  private async porUuid(uuid: string) {
    const [f] = await this.db.query(
      `SELECT id, sha256, usuario_id FROM evidencias_foto WHERE uuid = $1`,
      [uuid],
    );
    return f as { id: number; sha256: string; usuario_id: number } | undefined;
  }

  /** Comprueba tarea, registro o evento y que sean del usuario. */
  private async resolverDestino(actor: UsuarioSesion, dto: SubirEvidenciaDto) {
    if (dto.afectacion_evento_id != null || dto.afectacion_evento_uuid != null) {
      // Identificador que genera el celular de Sanidad: Ander lo llamó id_cliente (uuid antes).
      const [{ hay, col_uuid }] = await this.db.query(
        `SELECT to_regclass('public.fito_afectaciones') IS NOT NULL AS hay,
                (SELECT column_name FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'fito_afectaciones'
                    AND column_name IN ('id_cliente', 'uuid')
                  ORDER BY column_name = 'id_cliente' DESC LIMIT 1) AS col_uuid`,
      );
      if (!hay)
        throw new NotFoundException(
          'El módulo de Sanidad aún no tiene su tabla de eventos',
        );
      if (dto.afectacion_evento_uuid != null && !col_uuid) {
        throw new BadRequestException(
          'Esta base aún no tiene fito_afectaciones.id_cliente: envíe afectacion_evento_id',
        );
      }
      const [ev] = await this.db.query(
        dto.afectacion_evento_id != null
          ? `SELECT id, registrado_por, estado::text AS estado FROM fito_afectaciones WHERE id = $1`
          : `SELECT id, registrado_por, estado::text AS estado FROM fito_afectaciones
              WHERE ${col_uuid === 'id_cliente' ? 'id_cliente' : 'uuid'}::text = lower($1)`,
        [dto.afectacion_evento_id ?? dto.afectacion_evento_uuid],
      );
      if (!ev)
        throw new NotFoundException('El evento de Sanidad no existe todavía');
      if (ev.registrado_por !== actor.sub)
        throw new ForbiddenException('Ese evento lo registró otra persona');
      if (ev.estado === 'ANULADO')
        throw new ConflictException(
          'El evento está anulado: no acepta fotos nuevas',
        );
      return {
        tareaId: null,
        registroId: null,
        eventoId: ev.id as number,
      };
    }

    let tareaId = dto.tarea_id ?? null;
    let registroId: number | null = null;
    let plantaId: number | null = null;
    if (dto.registro_id != null || dto.registro_uuid != null) {
      const [rg] = await this.db.query(
        dto.registro_id != null
          ? `SELECT id, tarea_id, planta_id, estado::text AS estado FROM registros WHERE id = $1`
          : `SELECT id, tarea_id, planta_id, estado::text AS estado FROM registros WHERE uuid = $1`,
        [dto.registro_id ?? dto.registro_uuid],
      );
      if (!rg)
        throw new NotFoundException(
          'El registro no existe todavía (¿aún no sincroniza?)',
        );
      if (tareaId != null && rg.tarea_id !== tareaId)
        throw new ConflictException('El registro es de otra tarea');
      if (rg.estado === 'ANULADO') {
        throw new ConflictException(
          'El registro está anulado: la foto va con el registro nuevo',
        );
      }
      tareaId = rg.tarea_id;
      registroId = rg.id;
      plantaId = rg.planta_id;
    }
    const [t] = await this.db.query(
      `SELECT usuario_id, estado::text AS estado FROM tareas WHERE id = $1`,
      [tareaId],
    );
    if (!t) throw new NotFoundException('La tarea no existe');
    if (t.usuario_id !== actor.sub)
      throw new ForbiddenException('Esta tarea no está asignada a ti');
    if (t.estado === 'CANCELADA')
      throw new ConflictException('La tarea está cancelada');
    const c = await this.cuentaTarea(this.db, tareaId!);
    if (c?.porPlanta) {
      // v14: la actividad marcó plantas → la foto va con su registro, máximo 2 por planta.
      if (registroId == null) {
        throw new BadRequestException(
          'La actividad marcó plantas: envíe la foto con el registro de su planta (registro_uuid o registro_id)',
        );
      }
      const [{ n }] = await this.db.query(
        `SELECT count(*)::int AS n FROM evidencias_foto f JOIN registros r ON r.id = f.registro_id
          WHERE f.tarea_id = $1 AND NOT f.oculta AND r.estado::text <> 'ANULADO'
            AND (r.id = $2 OR ($3::int IS NOT NULL AND r.planta_id = $3))`,
        [tareaId, registroId, plantaId],
      );
      if (n >= MAX_FOTOS_PLANTA)
        throw new UnprocessableEntityException({
          message: `Esa planta ya tiene ${MAX_FOTOS_PLANTA} fotos visibles (máximo por planta)`,
          registro_id: registroId,
          planta_id: plantaId,
          tiene: n,
          maximo: MAX_FOTOS_PLANTA,
        });
    } else if (c && c.tiene >= MAX_FOTOS)
      throw new UnprocessableEntityException(
        `La tarea ya tiene ${MAX_FOTOS} fotos visibles (máximo)`,
      );
    return { tareaId, registroId, eventoId: null };
  }

  /** Revisa que sea una imagen real y la deja en JPEG de 1600 px como máximo, sin EXIF, más su miniatura. */
  private async procesar(buffer: Buffer) {
    let formato: string | undefined;
    try {
      formato = (
        await sharp(buffer, { limitInputPixels: MAX_PIXELES }).metadata()
      ).format;
    } catch {
      throw new UnsupportedMediaTypeException(
        'El archivo no es una imagen válida',
      );
    }
    if (!formato || !FORMATOS.includes(formato)) {
      throw new UnsupportedMediaTypeException(
        'Formato no admitido: envíe JPEG, PNG o WebP',
      );
    }
    try {
      // rotate() aplica la orientación de la cámara; sin withMetadata() no se copia el EXIF (ni el GPS).
      const { data: principal, info } = await sharp(buffer, {
        limitInputPixels: MAX_PIXELES,
      })
        .rotate()
        .resize({
          width: LADO_MAYOR,
          height: LADO_MAYOR,
          fit: 'inside',
          withoutEnlargement: true,
        })
        .flatten({ background: '#ffffff' })
        .jpeg({ quality: 80, mozjpeg: true })
        .toBuffer({ resolveWithObject: true });
      const miniatura = await sharp(principal)
        .resize({
          width: LADO_MINIATURA,
          height: LADO_MINIATURA,
          fit: 'inside',
        })
        .jpeg({ quality: 70, mozjpeg: true })
        .toBuffer();
      return { principal, miniatura, ancho: info.width, alto: info.height };
    } catch {
      throw new UnsupportedMediaTypeException('No se pudo procesar la imagen');
    }
  }

  private rutaAbsoluta(relativa: string) {
    const abs = path.resolve(this.raiz, relativa);
    if (!abs.startsWith(this.raiz + path.sep))
      throw new BadRequestException('Ruta de archivo inválida');
    return abs;
  }

  /** La foto de una tarea la ve su estudiante o quien gestiona actividades. */
  private async puedeVerTarea(actor: UsuarioSesion, tareaId: number) {
    const [t] = await this.db.query(
      `SELECT usuario_id FROM tareas WHERE id = $1`,
      [tareaId],
    );
    if (!t) throw new NotFoundException('Tarea no encontrada');
    if (
      t.usuario_id !== actor.sub &&
      !actor.permisos.includes('AGRO_ACTIVIDADES')
    ) {
      throw new ForbiddenException('No puedes ver las fotos de esta tarea');
    }
  }

  /** La foto de un evento la ve quien lo registró, el docente o Sanidad. */
  private async puedeVerEvento(actor: UsuarioSesion, eventoId: number) {
    const [{ hay }] = await this.db.query(
      `SELECT to_regclass('public.fito_afectaciones') IS NOT NULL AS hay`,
    );
    if (!hay) throw new NotFoundException('Evento no encontrado');
    const [ev] = await this.db.query(
      `SELECT registrado_por FROM fito_afectaciones WHERE id = $1`,
      [eventoId],
    );
    if (!ev) throw new NotFoundException('Evento no encontrado');
    const permitido = ['AGRO_ACTIVIDADES', 'AGRO_LOTES', 'FITO_REGISTRAR'].some(
      (p) => actor.permisos.includes(p),
    );
    if (ev.registrado_por !== actor.sub && !permitido) {
      throw new ForbiddenException('No puedes ver las fotos de este evento');
    }
  }
}
