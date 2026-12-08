import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import type { UsuarioSesion } from '../auth/guards/sesion.guard';
import { auditar, camposDelTipo, diaFinalizacion, plantasDeActividad } from './comun';
import { FiltroResultadosDto, ValidacionRegistroDto } from './dto/agronomia.dto';
import { EvidenciasService } from './evidencias.service';

/** Columnas genéricas de `registros` que puede etiquetar `tipos_tarea_campos`. */
const CAMPOS = ['entero_1', 'entero_2', 'entero_3', 'decimal_1', 'decimal_2', 'texto_1', 'texto_2', 'fecha_1', 'fecha_2'];

const TEXTO_ESTADO: Record<string, string> = { REGISTRADO: 'por revisar', VALIDADO: 'validado', ANULADO: 'anulado' };

interface CampoTipo {
  campo: string;
  etiqueta: string;
  unidad: string | null;
  obligatorio: boolean;
  opciones: { valor: string; etiqueta: string }[] | null;
}

/**
 * Resultados que devuelven los estudiantes (tabla `registros`, que escribe la
 * app de Producción). El ERP solo los muestra con sus etiquetas y cambia su
 * estado: validar o anular. El motivo y quién lo hizo quedan en `auditoria`.
 */
@Injectable()
export class ResultadosService {
  constructor(
    private readonly db: DataSource,
    private readonly evidencias: EvidenciasService,
  ) {}

  /** Agrega a cada registro las fotos de su tarea (v13): `evidencia` = mínimo, cuántas cuentan y la lista. */
  private async conFotos<T extends Record<string, unknown>>(filas: T[], m: EntityManager | DataSource = this.db) {
    const mapa = await this.evidencias.deTareas([...new Set(filas.map((f) => Number(f['tarea_id'])))], m);
    return filas.map((f) => ({ ...f, evidencia: mapa.get(Number(f['tarea_id'])) }));
  }

  private consulta(donde: string) {
    return `
      SELECT rg.id, rg.tarea_id, rg.estado, rg.descripcion, rg.planta_id, pr.codigo_planta,
             rg.fecha_registro, rg.uuid, rg.motivo_anulacion,
             rg.entero_1, rg.entero_2, rg.entero_3, rg.decimal_1::float8 AS decimal_1, rg.decimal_2::float8 AS decimal_2,
             rg.texto_1, rg.texto_2, rg.fecha_1::text AS fecha_1, rg.fecha_2::text AS fecha_2,
             t.estado AS estado_tarea, t.fecha_inicio::text AS fecha_inicio, t.fecha_fin::text AS fecha_fin,
             ${diaFinalizacion()}::text AS fecha_finalizacion,
             t.planificacion_id, p.titulo, t.tipo_tarea_id, tt.nombre_tarea AS tipo, tt.color,
             t.lote_id, l.nombre_lote AS lote,
             t.usuario_id, trim(u.nombres || ' ' || u.apellidos) AS estudiante,
             CASE WHEN p.id IS NOT NULL THEN ${plantasDeActividad('p.id')} ELSE '[]' END AS plantas,
             ${camposDelTipo('t.tipo_tarea_id')} AS campos,
             coalesce((SELECT json_agg(json_build_object('nombre', i.nombre, 'unidad', i.unidad,
                                                         'usado', ti.cantidad_usada::float8) ORDER BY i.nombre)
                         FROM tarea_insumos ti JOIN insumos i ON i.id = ti.insumo_id
                        WHERE ti.tarea_id = t.id), '[]') AS insumos,
             (SELECT a.descripcion FROM auditoria a
               WHERE a.tabla_afectada = 'registros' AND a.registro_id = rg.id
               ORDER BY a.id DESC LIMIT 1) AS ultima_revision
        FROM registros rg
        JOIN tareas t ON t.id = rg.tarea_id
        JOIN tipos_tarea tt ON tt.id = t.tipo_tarea_id
        JOIN lotes l ON l.id = t.lote_id
        JOIN usuarios u ON u.id = t.usuario_id
        LEFT JOIN planificaciones p ON p.id = t.planificacion_id
        LEFT JOIN plantas pr ON pr.id = rg.planta_id
       WHERE ${donde}`;
  }

  /** Los valores llenos del registro, cada uno con la etiqueta de su tipo de tarea. */
  private conEtiquetas(fila: Record<string, unknown> & { campos: CampoTipo[] }) {
    const datos = CAMPOS.filter((c) => fila[c] !== null && fila[c] !== undefined).map((c) => {
      const def = fila.campos.find((x) => x.campo === c);
      // En los campos de lista la app guarda el valor (FLOR_ABIERTA); se muestra su etiqueta.
      const opcion = def?.opciones?.find((o) => o.valor === fila[c]);
      return {
        campo: c,
        etiqueta: def?.etiqueta ?? c,
        unidad: def?.unidad ?? null,
        valor: opcion?.etiqueta ?? fila[c],
      };
    });
    const faltan = fila.campos.filter((x) => x.obligatorio && (fila[x.campo] === null || fila[x.campo] === undefined));
    const resto = Object.fromEntries(Object.entries(fila).filter(([k]) => !CAMPOS.includes(k) && k !== 'campos'));
    return { ...resto, datos, faltan: faltan.map((x) => x.etiqueta) };
  }

  async listar(filtro: FiltroResultadosDto) {
    const filas = await this.db.query(
      `${this.consulta(`($1::registros_estado_enum IS NULL OR rg.estado = $1)
                         AND ($2::int IS NULL OR t.planificacion_id = $2)
                         AND ($3::int IS NULL OR t.lote_id = $3)`)}
       -- Lo más reciente primero: la tarea con la última entrega del estudiante arriba (aunque aún
       -- no la marque como terminada); dentro de la tarea, sus plantas en orden de la cuadrícula.
       ORDER BY max(rg.fecha_registro) OVER (PARTITION BY rg.tarea_id) DESC NULLS LAST,
                t.fecha_finalizacion DESC NULLS LAST, t.id DESC, pr.fila NULLS FIRST, pr.columna, rg.id
       LIMIT 500`,
      [filtro.estado ?? null, filtro.planificacion_id ?? null, filtro.lote_id ?? null],
    );
    return this.conFotos(filas.map((f: Record<string, unknown> & { campos: CampoTipo[] }) => this.conEtiquetas(f)));
  }

  async obtener(id: number, m: EntityManager | DataSource = this.db) {
    const [fila] = await m.query(this.consulta('rg.id = $1'), [id]);
    if (!fila) throw new NotFoundException('Registro no encontrado');
    const [conFotos] = await this.conFotos([this.conEtiquetas(fila)], m);
    return conFotos;
  }

  /** Cuántos registros esperan revisión (para el panel y el menú). */
  async porRevisar() {
    const [{ n }] = await this.db.query(`SELECT count(*)::int AS n FROM registros WHERE estado = 'REGISTRADO'`);
    return { por_revisar: n as number };
  }

  async validar(actor: UsuarioSesion, id: number, dto: ValidacionRegistroDto) {
    if (dto.estado === 'ANULADO' && !dto.motivo) {
      throw new BadRequestException('Indique el motivo para anular el registro');
    }
    return this.db.transaction(async (m) => this.validarEn(m, actor, id, dto));
  }

  /**
   * Valida o anula de una vez todos los registros por revisar de una tarea (uno
   * por planta). Devuelve los registros cambiados.
   */
  async validarTarea(actor: UsuarioSesion, tareaId: number, dto: ValidacionRegistroDto) {
    if (dto.estado === 'REGISTRADO') {
      throw new BadRequestException('Solo se pueden validar o anular los registros de la tarea');
    }
    if (dto.estado === 'ANULADO' && !dto.motivo) {
      throw new BadRequestException('Indique el motivo para anular los registros');
    }
    return this.db.transaction(async (m) => {
      const filas: { id: number }[] = await m.query(
        `SELECT id FROM registros WHERE tarea_id = $1 AND estado = 'REGISTRADO' ORDER BY id FOR UPDATE`,
        [tareaId],
      );
      if (filas.length === 0) throw new BadRequestException('La tarea no tiene registros por revisar');
      const cambiados: Awaited<ReturnType<ResultadosService["obtener"]>>[] = [];
      for (const { id } of filas) cambiados.push(await this.validarEn(m, actor, id, dto));
      return cambiados;
    });
  }

  /**
   * ¿Postcosecha (Cárdenas) ya recibió la fruta de este registro? Lee su tabla
   * `recepciones` solo si existe; mientras no exista responde false.
   */
  private async recibidaEnPostcosecha(m: EntityManager, registroId: number): Promise<boolean> {
    // Se comprueba la columna antes de consultar: un error dentro de la
    // transacción la dejaría abortada.
    const [{ existe }] = await m.query(
      `SELECT EXISTS (SELECT 1 FROM information_schema.columns
                       WHERE table_schema = 'public' AND table_name = 'recepciones'
                         AND column_name = 'registro_id') AS existe`,
    );
    if (!existe) return false;
    const [{ recibida }] = await m.query(
      `SELECT EXISTS (SELECT 1 FROM recepciones WHERE registro_id = $1) AS recibida`,
      [registroId],
    );
    return recibida as boolean;
  }

  private async validarEn(m: EntityManager, actor: UsuarioSesion, id: number, dto: ValidacionRegistroDto) {
    const [actual] = await m.query(
      `SELECT rg.estado, rg.tarea_id, t.estado AS estado_tarea, t.usuario_id, tt.nombre_tarea AS tipo, pl.codigo_planta
         FROM registros rg JOIN tareas t ON t.id = rg.tarea_id JOIN tipos_tarea tt ON tt.id = t.tipo_tarea_id
         LEFT JOIN plantas pl ON pl.id = rg.planta_id
        WHERE rg.id = $1 FOR UPDATE OF rg, t`,
      [id],
    );
    if (!actual) throw new NotFoundException('Registro no encontrado');
    if (actual.estado === dto.estado) {
      throw new BadRequestException(`El registro ya está ${TEXTO_ESTADO[dto.estado]}`);
    }
    // Acuerdo con Postcosecha: solo recibe cosechas validadas, y una cosecha ya
    // recibida no puede volver a revisión ni anularse (su fruta ya se entregó o vendió).
    if (actual.estado === 'VALIDADO' && (await this.recibidaEnPostcosecha(m, id))) {
      throw new ConflictException(
        'Esta cosecha ya fue recibida en Postcosecha: no se puede anular ni devolver a revisión',
      );
    }
    try {
      // El motivo queda en el registro para que el estudiante lo vea en mis-tareas.
      await m.query(`UPDATE registros SET estado = $2, motivo_anulacion = $3 WHERE id = $1`, [
        id,
        dto.estado,
        dto.estado === 'ANULADO' ? dto.motivo : null,
      ]);
    } catch (e) {
      // uq_registros_pendiente_por_planta: ya hay otro registro por revisar de esa planta
      if ((e as { code?: string }).code === '23505') {
        throw new BadRequestException('Ya hay otro registro por revisar de esa tarea y planta');
      }
      throw e;
    }
    await auditar(m, actor, {
      tabla: 'registros',
      accion: 'UPDATE',
      registroId: id,
      descripcion:
        `Registro de ${actual.tipo}${actual.codigo_planta ? ` (planta ${actual.codigo_planta})` : ''} ${TEXTO_ESTADO[dto.estado]} (antes ${TEXTO_ESTADO[actual.estado]})` +
        (dto.motivo ? `. Motivo: ${dto.motivo}` : ''),
    });
    // Anular = hay que corregirlo: la tarea vuelve a EN_PROCESO para que le
    // aparezca pendiente al estudiante, que registra una fila nueva y la vuelve
    // a finalizar (el trigger borra fecha_finalizacion y pone la nueva).
    if (dto.estado === 'ANULADO' && actual.estado_tarea === 'FINALIZADA') {
      await m.query(`UPDATE tareas SET estado = 'EN_PROCESO' WHERE id = $1`, [actual.tarea_id]);
      await auditar(m, actor, {
        tabla: 'tareas',
        accion: 'UPDATE',
        registroId: actual.tarea_id,
        descripcion: `Estado de la tarea: FINALIZADA → EN_PROCESO (registro ${id} anulado, debe corregirse)`,
      });
      actual.estado_tarea = 'EN_PROCESO';
    }
    return this.obtener(id, m);
  }
}
