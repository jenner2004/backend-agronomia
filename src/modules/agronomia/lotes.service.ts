import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import type { UsuarioSesion } from '../auth/guards/sesion.guard';
import { ActualizarPlantaDto, CrearLoteDto } from './dto/agronomia.dto';
import { auditar, edadMesesSql, hoy } from './comun';

const COLUMNAS_LOTE = `
  l.id, l.codigo_lote, l.nombre_lote, l.ubicacion, l.area_hectareas::float8 AS area_hectareas,
  l.estado, l.etapa, l.cantidad_arboles, l.fecha_siembra::text AS fecha_siembra,
  l.fecha_siembra_estimada, l.fecha_inicio_registro::text AS fecha_inicio_registro, l.variedad,
  l.terreno_id, te.nombre AS terreno, l.fila_inicio, l.fila_fin, l.col_inicio, l.col_fin,
  CASE WHEN l.etapa = 'PLANTADO' AND l.fecha_siembra IS NOT NULL
       THEN ${edadMesesSql('l.fecha_siembra')} END AS edad_meses,
  (SELECT count(*)::int FROM plantas p WHERE p.lote_id = l.id) AS plantas_registradas,
  (SELECT count(*)::int FROM plantas p WHERE p.lote_id = l.id AND p.estado_planta <> 'INACTIVA') AS plantas_activas,
  (SELECT max(t.fecha_fin)::text FROM tareas t
    WHERE t.lote_id = l.id AND t.estado = 'FINALIZADA') AS ultima_actividad,
  (SELECT count(*)::int FROM tareas t
    WHERE t.lote_id = l.id AND t.estado IN ('PENDIENTE', 'EN_PROCESO')) AS tareas_pendientes,
  (SELECT count(*)::int FROM tareas t
    WHERE t.lote_id = l.id AND t.estado IN ('PENDIENTE', 'EN_PROCESO')
      AND t.fecha_fin < current_date) AS tareas_vencidas`;
const DESDE_LOTES = `lotes l LEFT JOIN terrenos te ON te.id = l.terreno_id`;

/** Terreno bloqueado para validar y generar lotes sin carreras entre peticiones. */
export interface TerrenoBloqueado {
  id: number;
  codigo: string;
  columnas: number;
  filas: number;
  distancia_plantas_m: number;
  distancia_filas_m: number;
  estado: string;
}

export const bloquearTerreno = async (m: EntityManager, id: number): Promise<TerrenoBloqueado> => {
  const [t] = await m.query(
    `SELECT id, codigo, columnas, filas, distancia_plantas_m::float8 AS distancia_plantas_m,
            distancia_filas_m::float8 AS distancia_filas_m, estado
       FROM terrenos WHERE id = $1 FOR UPDATE`,
    [id],
  );
  if (!t) throw new BadRequestException('El terreno no existe');
  return t;
};

interface Rectangulo {
  fila_inicio: number;
  fila_fin: number;
  col_inicio: number;
  col_fin: number;
}

/**
 * Lotes (plantaciones): etapa, edad y, desde la versión 8, su lugar en la
 * cuadrícula de un terreno. Un lote plantado de un terreno tiene una planta por
 * celda; su número de árboles y su área salen del rectángulo y del marco de
 * plantación. Si no se conoce la fecha exacta de siembra, se estima con la edad.
 */
@Injectable()
export class LotesService {
  constructor(private readonly db: DataSource) {}

  listar(terrenoId?: number) {
    return this.db.query(
      `SELECT ${COLUMNAS_LOTE} FROM ${DESDE_LOTES}
        WHERE ($1::int IS NULL OR l.terreno_id = $1)
        ORDER BY l.estado, l.nombre_lote`,
      [terrenoId ?? null],
    );
  }

  async obtener(id: number, m: EntityManager | DataSource = this.db) {
    const [lote] = await m.query(`SELECT ${COLUMNAS_LOTE} FROM ${DESDE_LOTES} WHERE l.id = $1`, [id]);
    if (!lote) throw new NotFoundException('Lote no encontrado');
    return lote;
  }

  /** Detalle del lote para su dashboard: actividades, insumos e historial. */
  async detalle(id: number) {
    const lote = await this.obtener(id);
    const [porTipo, insumos, historial, proximas] = await Promise.all([
      this.db.query(
        `SELECT tt.nombre_tarea AS tipo, tt.color,
                count(*) FILTER (WHERE t.estado = 'FINALIZADA')::int AS finalizadas,
                count(*) FILTER (WHERE t.estado IN ('PENDIENTE', 'EN_PROCESO'))::int AS pendientes
           FROM tareas t JOIN tipos_tarea tt ON tt.id = t.tipo_tarea_id
          WHERE t.lote_id = $1 AND t.estado <> 'CANCELADA'
          GROUP BY tt.nombre_tarea, tt.color ORDER BY 3 DESC, 1`,
        [id],
      ),
      this.db.query(
        `SELECT * FROM (
           SELECT i.nombre, i.unidad,
                  coalesce((SELECT sum(pi.cantidad_planificada) FROM planificacion_insumos pi
                              JOIN planificaciones p ON p.id = pi.planificacion_id
                             WHERE p.lote_id = $1 AND p.estado = 'ACTIVA' AND pi.insumo_id = i.id), 0)::float8 AS planificado,
                  coalesce((SELECT sum(ti.cantidad_usada) FROM tarea_insumos ti
                              JOIN tareas t ON t.id = ti.tarea_id
                             WHERE t.lote_id = $1 AND ti.insumo_id = i.id), 0)::float8 AS usado
             FROM insumos i) x
          WHERE planificado > 0 OR usado > 0
          ORDER BY nombre`,
        [id],
      ),
      this.db.query(
        `SELECT t.id, tt.nombre_tarea AS tipo, tt.color, t.estado,
                t.fecha_inicio::text AS fecha_inicio, t.fecha_fin::text AS fecha_fin,
                u.nombres || ' ' || u.apellidos AS responsable
           FROM tareas t
           JOIN tipos_tarea tt ON tt.id = t.tipo_tarea_id
           JOIN usuarios u ON u.id = t.usuario_id
          WHERE t.lote_id = $1
          ORDER BY t.fecha_inicio DESC NULLS LAST, t.id DESC LIMIT 15`,
        [id],
      ),
      this.db.query(
        `SELECT p.id, p.titulo, p.fecha::text AS fecha, tt.nombre_tarea AS tipo, tt.color
           FROM planificaciones p JOIN tipos_tarea tt ON tt.id = p.tipo_tarea_id
          WHERE p.lote_id = $1 AND p.estado = 'ACTIVA' AND p.fecha >= current_date
          ORDER BY p.fecha, p.hora_inicio NULLS FIRST LIMIT 8`,
        [id],
      ),
    ]);
    return { lote, porTipo, insumos, historial, proximas };
  }

  plantas(id: number) {
    return this.db.query(
      `SELECT id, codigo_planta, estado_planta, fecha_siembra::text AS fecha_siembra, fila, columna
         FROM plantas WHERE lote_id = $1 ORDER BY fila NULLS LAST, columna, codigo_planta`,
      [id],
    );
  }

  /** Fecha de siembra a guardar: la exacta, o la estimada a partir de la edad. */
  fechaSiembra(dto: Pick<CrearLoteDto, 'etapa' | 'fecha_siembra' | 'edad_anios' | 'edad_meses'>) {
    if (dto.etapa === 'PREPARACION_TERRENO') return { fecha: null, anios: 0, meses: 0, estimada: false };
    if (dto.fecha_siembra) {
      if (dto.fecha_siembra > hoy()) {
        throw new BadRequestException('La fecha de siembra no puede ser futura');
      }
      return { fecha: dto.fecha_siembra, anios: 0, meses: 0, estimada: false };
    }
    if (dto.edad_anios == null && dto.edad_meses == null) {
      throw new BadRequestException('Indique la fecha de siembra o la edad de la plantación');
    }
    return { fecha: null as string | null, anios: dto.edad_anios ?? 0, meses: dto.edad_meses ?? 0, estimada: true };
  }

  /** Rectángulo pedido, validado contra el terreno (el trigger de la base vigila además el solape). */
  private rectangulo(dto: CrearLoteDto, terreno: TerrenoBloqueado | null): Rectangulo | null {
    const r = [dto.fila_inicio, dto.fila_fin, dto.col_inicio, dto.col_fin];
    if (!terreno) {
      if (r.some((v) => v != null)) throw new BadRequestException('Elija el terreno del lote');
      return null;
    }
    if (r.some((v) => v == null)) throw new BadRequestException('Marque en el mapa el lugar del lote');
    const [fi, ff, ci, cf] = r as number[];
    if (ff < fi || cf < ci) throw new BadRequestException('El rectángulo del lote no es válido');
    if (ff > terreno.filas || cf > terreno.columnas) throw new BadRequestException('El lote se sale del terreno');
    if (terreno.estado !== 'ACTIVO') throw new BadRequestException('El terreno está retirado');
    return { fila_inicio: fi, fila_fin: ff, col_inicio: ci, col_fin: cf };
  }

  /** Árboles y área de un rectángulo con el marco de plantación del terreno. */
  private medidas(r: Rectangulo, t: TerrenoBloqueado) {
    const arboles = (r.fila_fin - r.fila_inicio + 1) * (r.col_fin - r.col_inicio + 1);
    const area = Math.round(((arboles * t.distancia_plantas_m * t.distancia_filas_m) / 10_000) * 100) / 100;
    return { arboles, area: area > 0 ? area : null };
  }

  /** Una planta por celda del lote (código L001-F03C07), con la fecha de siembra del lote. */
  private async generarPlantas(m: EntityManager, loteId: number) {
    const [{ n }] = await m.query(
      `WITH nuevas AS (
         INSERT INTO plantas (lote_id, codigo_planta, fecha_siembra, estado_planta, fila, columna)
         SELECT l.id, l.codigo_lote || '-F' || lpad(f::text, 2, '0') || 'C' || lpad(c::text, 2, '0'),
                l.fecha_siembra, 'ACTIVA', f, c
           FROM lotes l, generate_series(l.fila_inicio::int, l.fila_fin::int) f,
                generate_series(l.col_inicio::int, l.col_fin::int) c
          WHERE l.id = $1 AND l.fila_inicio IS NOT NULL
         ON CONFLICT DO NOTHING RETURNING 1)
       SELECT count(*)::int AS n FROM nuevas`,
      [loteId],
    );
    return n as number;
  }

  /**
   * Inserta un lote dentro de una transacción ya abierta (lo usan crear y el
   * reparto del terreno). Si es de un terreno y está plantado, crea sus plantas.
   */
  async insertar(m: EntityManager, actor: UsuarioSesion, dto: CrearLoteDto, terreno: TerrenoBloqueado | null) {
    const f = this.fechaSiembra(dto);
    const r = this.rectangulo(dto, terreno);
    const medidas = r && terreno ? this.medidas(r, terreno) : null;
    const [{ id }] = await m.query(
      `INSERT INTO lotes (codigo_lote, nombre_lote, ubicacion, area_hectareas, etapa, cantidad_arboles,
                          fecha_siembra, fecha_siembra_estimada, variedad,
                          terreno_id, fila_inicio, fila_fin, col_inicio, col_fin)
       VALUES ($1, $2, $3, $4, $5, $6,
               CASE WHEN $10 THEN (current_date - make_interval(years => $8, months => $9))::date
                    ELSE $7::date END,
               $10, $11, $12, $13, $14, $15, $16)
       RETURNING id`,
      [
        dto.codigo_lote, dto.nombre_lote, dto.ubicacion ?? null,
        medidas ? medidas.area : (dto.area_hectareas ?? null), dto.etapa,
        medidas ? medidas.arboles : (dto.cantidad_arboles ?? null), f.fecha, f.anios, f.meses, f.estimada,
        dto.variedad ?? null, terreno?.id ?? null,
        r?.fila_inicio ?? null, r?.fila_fin ?? null, r?.col_inicio ?? null, r?.col_fin ?? null,
      ],
    );
    const plantas = dto.etapa === 'PLANTADO' && r ? await this.generarPlantas(m, id) : 0;
    await auditar(m, actor, {
      tabla: 'lotes', accion: 'INSERT', registroId: id,
      descripcion: `Alta del lote ${dto.codigo_lote} «${dto.nombre_lote}» (${dto.etapa})`
        + (r && terreno ? ` en el terreno ${terreno.codigo}, filas ${r.fila_inicio}-${r.fila_fin} y columnas ${r.col_inicio}-${r.col_fin}` : '')
        + (plantas ? `, ${plantas} plantas` : ''),
    });
    return id as number;
  }

  async crear(actor: UsuarioSesion, dto: CrearLoteDto) {
    const id = await this.db.transaction(async (m) => {
      const terreno = dto.terreno_id ? await bloquearTerreno(m, dto.terreno_id) : null;
      return this.insertar(m, actor, dto, terreno);
    });
    return this.obtener(id);
  }

  async actualizar(actor: UsuarioSesion, id: number, dto: CrearLoteDto & { estado?: string }) {
    const actual = await this.obtener(id);
    const f = this.fechaSiembra(dto);
    await this.db.transaction(async (m) => {
      // El terreno de un lote no cambia; su rectángulo solo mientras no tenga plantas.
      const terreno = actual.terreno_id ? await bloquearTerreno(m, actual.terreno_id) : null;
      if (dto.terreno_id && dto.terreno_id !== actual.terreno_id) {
        throw new BadRequestException('Un lote no puede cambiar de terreno: retírelo y cree otro');
      }
      const r = terreno
        ? this.rectangulo({ ...dto, fila_inicio: dto.fila_inicio ?? actual.fila_inicio, fila_fin: dto.fila_fin ?? actual.fila_fin,
            col_inicio: dto.col_inicio ?? actual.col_inicio, col_fin: dto.col_fin ?? actual.col_fin }, terreno)
        : null;
      const movido = !!r && (r.fila_inicio !== actual.fila_inicio || r.fila_fin !== actual.fila_fin
        || r.col_inicio !== actual.col_inicio || r.col_fin !== actual.col_fin);
      if (movido && actual.plantas_registradas > 0) {
        throw new BadRequestException('No se puede mover un lote que ya tiene plantas: retírelo y cree otro');
      }
      const medidas = r && terreno ? this.medidas(r, terreno) : null;
      await m.query(
        `UPDATE lotes SET codigo_lote = $2, nombre_lote = $3, ubicacion = $4, area_hectareas = $5,
                etapa = $6, cantidad_arboles = $7,
                fecha_siembra = CASE WHEN $11 THEN (current_date - make_interval(years => $9, months => $10))::date
                                     ELSE $8::date END,
                fecha_siembra_estimada = $11, variedad = $12,
                fila_inicio = $13, fila_fin = $14, col_inicio = $15, col_fin = $16
          WHERE id = $1`,
        [
          id, dto.codigo_lote, dto.nombre_lote, dto.ubicacion ?? null,
          medidas ? medidas.area : (dto.area_hectareas ?? null), dto.etapa,
          medidas ? medidas.arboles : (dto.cantidad_arboles ?? null), f.fecha, f.anios, f.meses, f.estimada,
          dto.variedad ?? null, r?.fila_inicio ?? null, r?.fila_fin ?? null, r?.col_inicio ?? null, r?.col_fin ?? null,
        ],
      );
      // Al pasar a plantado se crean las plantas que falten.
      const plantas = dto.etapa === 'PLANTADO' && r ? await this.generarPlantas(m, id) : 0;
      const cambios = [
        dto.etapa !== actual.etapa ? `etapa: ${actual.etapa} → ${dto.etapa}` : '',
        movido ? 'nueva posición en el terreno' : '',
        plantas ? `${plantas} plantas creadas` : '',
      ].filter(Boolean);
      await auditar(m, actor, {
        tabla: 'lotes', accion: 'UPDATE', registroId: id,
        descripcion: `Cambio del lote ${dto.codigo_lote} «${dto.nombre_lote}»${cambios.length ? ` (${cambios.join('; ')})` : ''}`,
      });
      if (dto.estado === 'INACTIVO' && actual.estado === 'ACTIVO') {
        await this.retirar(m, actor, [id], 'desactivado desde el formulario del lote');
      } else if (dto.estado === 'ACTIVO' && actual.estado === 'INACTIVO') {
        // El trigger de la base revisa que siga cabiendo en el terreno sin montarse en otro lote.
        await m.query(`UPDATE lotes SET estado = 'ACTIVO' WHERE id = $1`, [id]);
        await auditar(m, actor, { tabla: 'lotes', accion: 'UPDATE', registroId: id, descripcion: `Lote ${dto.codigo_lote} reactivado` });
      }
    });
    return this.obtener(id);
  }

  /**
   * Retira lotes: sus tareas pendientes y actividades activas se cancelan, sus
   * plantas quedan inactivas y el lote pasa a INACTIVO. No se borra nada.
   */
  async retirar(m: EntityManager, actor: UsuarioSesion, ids: number[], motivo: string) {
    if (!ids.length) return;
    const [tareas] = await m.query(
      `UPDATE tareas SET estado = 'CANCELADA'
        WHERE lote_id = ANY($1) AND estado IN ('PENDIENTE', 'EN_PROCESO') RETURNING id`,
      [ids],
    );
    const [actividades] = await m.query(
      `UPDATE planificaciones SET estado = 'CANCELADA'
        WHERE lote_id = ANY($1) AND estado = 'ACTIVA' RETURNING id`,
      [ids],
    );
    await m.query(`UPDATE plantas SET estado_planta = 'INACTIVA' WHERE lote_id = ANY($1)`, [ids]);
    const [lotes]: [{ id: number; codigo_lote: string }[], number] = await m.query(
      `UPDATE lotes SET estado = 'INACTIVO' WHERE id = ANY($1) AND estado = 'ACTIVO' RETURNING id, codigo_lote`,
      [ids],
    );
    await auditar(m, actor, ...lotes.map((l) => ({
      tabla: 'lotes', accion: 'UPDATE' as const, registroId: l.id,
      descripcion: `Lote ${l.codigo_lote} retirado (${motivo})`
        + (tareas.length || actividades.length
          ? `: ${actividades.length} actividades y ${tareas.length} tareas canceladas en los lotes retirados`
          : ''),
    })));
  }

  /** Estado de un árbol (enfermo, en producción, muerto = INACTIVA) o resiembra. */
  async actualizarPlanta(actor: UsuarioSesion, id: number, dto: ActualizarPlantaDto) {
    if (!dto.estado_planta && !dto.fecha_siembra) throw new BadRequestException('No hay cambios');
    if (dto.fecha_siembra && dto.fecha_siembra > hoy()) {
      throw new BadRequestException('La fecha de siembra no puede ser futura');
    }
    return this.db.transaction(async (m) => {
      const [p] = await m.query(
        `SELECT p.id, p.codigo_planta, p.estado_planta, p.fecha_siembra::text AS fecha_siembra, l.estado AS lote_estado
           FROM plantas p JOIN lotes l ON l.id = p.lote_id WHERE p.id = $1 FOR UPDATE OF p`,
        [id],
      );
      if (!p) throw new NotFoundException('Planta no encontrada');
      if (p.lote_estado !== 'ACTIVO') throw new BadRequestException('El lote de la planta está retirado');
      // Resembrar deja el árbol activo con su nueva fecha.
      const estado = dto.estado_planta ?? (dto.fecha_siembra ? 'ACTIVA' : p.estado_planta);
      const [nueva] = await m.query(
        `UPDATE plantas SET estado_planta = $2, fecha_siembra = coalesce($3::date, fecha_siembra)
          WHERE id = $1
          RETURNING id, codigo_planta, estado_planta, fecha_siembra::text AS fecha_siembra, fila, columna`,
        [id, estado, dto.fecha_siembra ?? null],
      ).then((r: [unknown[], number]) => r[0]);
      await auditar(m, actor, {
        tabla: 'plantas', accion: 'UPDATE', registroId: id,
        descripcion: `Planta ${p.codigo_planta}: `
          + [estado !== p.estado_planta ? `estado ${p.estado_planta} → ${estado}` : '',
             dto.fecha_siembra ? `resembrada el ${dto.fecha_siembra}` : ''].filter(Boolean).join('; '),
      });
      return nueva;
    });
  }
}
