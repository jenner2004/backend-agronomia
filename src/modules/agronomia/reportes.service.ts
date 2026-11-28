import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import type { UsuarioSesion } from '../auth/guards/sesion.guard';
import { FiltroHistorialDto, FiltroReporteDto } from './dto/agronomia.dto';
import { diaFinalizacion, edadMesesSql, esAdmin, escaparLike, validarRango } from './comun';
import { SanidadService } from './sanidad.service';
import { CondicionesService } from './condiciones.service';

/** Rango máximo de un reporte (un año y algo, para comparar semestres). */
const MAX_DIAS = 400;

/** Hoy en Ecuador (expresión SQL). */
const HOY = `(now() AT TIME ZONE 'America/Guayaquil')::date`;

/** Fecha que ubica una tarea en el periodo: su fecha límite o, si no tiene, la de inicio. */
const FECHA_TAREA = `coalesce(t.fecha_fin, t.fecha_inicio)`;

/**
 * Situación de una tarea `t` (expresión SQL). «Vencida» y «a tiempo» las
 * calcula el sistema; no tienen que ver con la prioridad que elige el docente.
 */
const SITUACION = `
  CASE WHEN t.estado = 'CANCELADA' THEN 'CANCELADA'
       WHEN t.estado = 'FINALIZADA' AND t.fecha_finalizacion IS NULL THEN 'SIN_FECHA'
       WHEN t.estado = 'FINALIZADA' AND ${diaFinalizacion()} <= t.fecha_fin THEN 'A_TIEMPO'
       WHEN t.estado = 'FINALIZADA' THEN 'CON_ATRASO'
       WHEN t.fecha_fin < ${HOY} THEN 'VENCIDA'
       ELSE 'EN_CURSO' END`;

/** Filtro de tareas `t` por periodo ($1, $2), lote ($3), curso ($4) y tipo de actividad ($5). */
const FILTRO_TAREAS = `
  ${FECHA_TAREA} BETWEEN $1::date AND $2::date
  AND ($3::int IS NULL OR t.lote_id = $3)
  AND ($5::int IS NULL OR t.tipo_tarea_id = $5)
  AND ($4::int IS NULL OR EXISTS (SELECT 1 FROM curso_estudiantes ce
                                   WHERE ce.curso_id = $4 AND ce.estudiante_id = t.usuario_id))`;

/**
 * Terminada con su resultado validado por el docente (expresión SQL). Con una fila
 * por planta, todas las que no se anularon deben estar validadas.
 */
const VALIDADA = `(t.estado = 'FINALIZADA'
  AND EXISTS (SELECT 1 FROM registros rg WHERE rg.tarea_id = t.id AND rg.estado = 'VALIDADO')
  AND NOT EXISTS (SELECT 1 FROM registros rg WHERE rg.tarea_id = t.id AND rg.estado = 'REGISTRADO'))`;

export type Situacion = 'A_TIEMPO' | 'CON_ATRASO' | 'SIN_FECHA' | 'VENCIDA' | 'EN_CURSO' | 'CANCELADA';

export interface Conteo {
  total: number;
  a_tiempo: number;
  con_atraso: number;
  sin_fecha: number;
  vencidas: number;
  en_curso: number;
  canceladas: number;
  /** Terminadas (a tiempo + con atraso + sin fecha). */
  terminadas: number;
  /** Terminadas con el resultado validado por el docente. */
  validadas: number;
  /** Terminadas sobre las que ya debían estar hechas (sin canceladas ni en curso); null si no hay. */
  cumplimiento: number | null;
  /** A tiempo sobre las terminadas con fecha conocida; null si no hay. */
  puntualidad: number | null;
}

const CAMPO: Record<Situacion, keyof Conteo> = {
  A_TIEMPO: 'a_tiempo',
  CON_ATRASO: 'con_atraso',
  SIN_FECHA: 'sin_fecha',
  VENCIDA: 'vencidas',
  EN_CURSO: 'en_curso',
  CANCELADA: 'canceladas',
};

const porcentaje = (parte: number, todo: number) => (todo ? Math.round((parte / todo) * 100) : null);

/** Suma filas {situacion, n} en un conteo con sus porcentajes. */
function contar(filas: { situacion: Situacion; n: number; validada?: boolean | null }[]): Conteo {
  const c: Conteo = {
    total: 0, a_tiempo: 0, con_atraso: 0, sin_fecha: 0, vencidas: 0, en_curso: 0, canceladas: 0,
    terminadas: 0, validadas: 0, cumplimiento: null, puntualidad: null,
  };
  for (const f of filas) {
    (c[CAMPO[f.situacion]] as number) += f.n;
    c.total += f.n;
    if (f.validada) c.validadas += f.n;
  }
  c.terminadas = c.a_tiempo + c.con_atraso + c.sin_fecha;
  c.cumplimiento = porcentaje(c.terminadas, c.terminadas + c.vencidas);
  c.puntualidad = porcentaje(c.a_tiempo, c.a_tiempo + c.con_atraso);
  return c;
}

/** Agrupa filas por una clave y cuenta cada grupo. */
function agrupar<T extends { situacion: Situacion; n: number; validada?: boolean | null }, E extends object>(
  filas: T[],
  clave: keyof T,
  extra: (f: T) => E,
): (E & Conteo)[] {
  const grupos = new Map<unknown, T[]>();
  for (const f of filas) grupos.set(f[clave], [...(grupos.get(f[clave]) ?? []), f]);
  return [...grupos.values()].map((g) => ({ ...extra(g[0]), ...contar(g) }));
}

/**
 * Reportes del módulo: cumplimiento, insumos, hoja de vida del lote, desempeño
 * de los estudiantes y uso de las recomendaciones. Los cálculos se hacen en la
 * base; aquí solo se agrupan y se calculan los porcentajes.
 */
@Injectable()
export class ReportesService {
  constructor(
    private readonly db: DataSource,
    private readonly sanidad: SanidadService,
    private readonly condiciones: CondicionesService,
  ) {}

  /** Valida el rango y que un docente solo filtre por sus propios cursos. */
  private async validar(actor: UsuarioSesion, f: FiltroReporteDto) {
    validarRango(f.desde, f.hasta, MAX_DIAS);
    if (f.curso_id) {
      const [curso] = await this.db.query(`SELECT docente_id FROM cursos WHERE id = $1`, [f.curso_id]);
      if (!curso) throw new NotFoundException('Curso no encontrado');
      if (!esAdmin(actor) && curso.docente_id !== actor.sub) {
        throw new ForbiddenException('Solo puedes ver los reportes de tus propios cursos');
      }
    }
    return [f.desde, f.hasta, f.lote_id ?? null, f.curso_id ?? null, f.tipo_tarea_id ?? null];
  }

  // -------------------------------------------------- 1. cumplimiento

  async cumplimiento(actor: UsuarioSesion, f: FiltroReporteDto) {
    const params = await this.validar(actor, f);
    const filas: {
      situacion: Situacion; n: number; validada: boolean; lote_id: number; lote: string;
      tipo_id: number; tipo: string; color: string | null; prioridad: string;
    }[] = await this.db.query(
      `SELECT ${SITUACION} AS situacion, count(*)::int AS n, ${VALIDADA} AS validada,
              t.lote_id, l.nombre_lote AS lote, t.tipo_tarea_id AS tipo_id, tt.nombre_tarea AS tipo, tt.color,
              coalesce(p.prioridad::text, 'MEDIA') AS prioridad
         FROM tareas t
         JOIN lotes l ON l.id = t.lote_id
         JOIN tipos_tarea tt ON tt.id = t.tipo_tarea_id
         LEFT JOIN planificaciones p ON p.id = t.planificacion_id
        WHERE ${FILTRO_TAREAS}
        GROUP BY 1, 3, t.lote_id, l.nombre_lote, t.tipo_tarea_id, tt.nombre_tarea, tt.color, 9`,
      params,
    );
    // Actividades del periodo que nadie tiene asignadas (no aplica al filtrar por curso).
    const [{ sin_asignar }] = f.curso_id
      ? [{ sin_asignar: null }]
      : await this.db.query(
          `SELECT count(*)::int AS sin_asignar FROM planificaciones p
            WHERE p.estado = 'ACTIVA' AND p.fecha BETWEEN $1::date AND $2::date
              AND ($3::int IS NULL OR p.lote_id = $3)
              AND ($4::int IS NULL OR p.tipo_tarea_id = $4)
              AND NOT EXISTS (SELECT 1 FROM tareas t WHERE t.planificacion_id = p.id AND t.estado <> 'CANCELADA')`,
          [...params.slice(0, 3), params[4]],
        );
    const orden = { ALTA: 0, MEDIA: 1, BAJA: 2 } as Record<string, number>;
    return {
      resumen: { ...contar(filas), actividades_sin_asignar: sin_asignar as number | null },
      por_lote: agrupar(filas, 'lote_id', (x) => ({ lote_id: x.lote_id, lote: x.lote }))
        .sort((a, b) => a.lote.localeCompare(b.lote)),
      por_tipo: agrupar(filas, 'tipo_id', (x) => ({ tipo: x.tipo, color: x.color }))
        .sort((a, b) => b.total - a.total),
      por_prioridad: agrupar(filas, 'prioridad', (x) => ({ prioridad: x.prioridad }))
        .sort((a, b) => orden[a.prioridad] - orden[b.prioridad]),
    };
  }

  // -------------------------------------------------- 2. insumos

  async insumos(actor: UsuarioSesion, f: FiltroReporteDto) {
    const [desde, hasta, lote] = await this.validar(actor, { ...f, curso_id: undefined });
    const dia = (c: string) => `(${c} AT TIME ZONE 'America/Guayaquil')::date`;
    const params = [desde, hasta, lote];
    const [insumos, porLote] = await Promise.all([
      this.db.query(
        `SELECT i.id, i.nombre, i.categoria, i.unidad, i.estado,
                i.stock_actual::float8 AS stock_actual, i.stock_minimo::float8 AS stock_minimo,
                coalesce((SELECT sum(pi.cantidad_planificada) FROM planificacion_insumos pi
                            JOIN planificaciones p ON p.id = pi.planificacion_id
                           WHERE pi.insumo_id = i.id AND p.estado = 'ACTIVA'
                             AND p.fecha BETWEEN $1::date AND $2::date
                             AND ($3::int IS NULL OR p.lote_id = $3)), 0)::float8 AS planificado,
                coalesce((SELECT sum(ti.cantidad_usada) FROM tarea_insumos ti JOIN tareas t ON t.id = ti.tarea_id
                           WHERE ti.insumo_id = i.id AND ${dia('ti.fecha_uso')} BETWEEN $1::date AND $2::date
                             AND ($3::int IS NULL OR t.lote_id = $3)), 0)::float8 AS usado,
                -- Compras y stock inicial (las devoluciones por corrección de un consumo no cuentan)
                coalesce((SELECT sum(mv.cantidad) FROM movimientos_insumo mv
                           WHERE mv.insumo_id = i.id AND mv.tipo = 'ENTRADA' AND mv.tarea_insumo_id IS NULL
                             AND ${dia('mv.fecha')} BETWEEN $1::date AND $2::date), 0)::float8 AS entradas,
                (SELECT count(*) FROM movimientos_insumo mv
                  WHERE mv.insumo_id = i.id AND mv.tipo = 'AJUSTE'
                    AND ${dia('mv.fecha')} BETWEEN $1::date AND $2::date)::int AS ajustes
           FROM insumos i
          ORDER BY i.estado, i.nombre`,
        params,
      ),
      this.db.query(
        `WITH plan AS (
           SELECT p.lote_id, pi.insumo_id, sum(pi.cantidad_planificada) AS planificado
             FROM planificacion_insumos pi JOIN planificaciones p ON p.id = pi.planificacion_id
            WHERE p.estado = 'ACTIVA' AND p.fecha BETWEEN $1::date AND $2::date
              AND ($3::int IS NULL OR p.lote_id = $3)
            GROUP BY 1, 2
         ), uso AS (
           SELECT t.lote_id, ti.insumo_id, sum(ti.cantidad_usada) AS usado
             FROM tarea_insumos ti JOIN tareas t ON t.id = ti.tarea_id
            WHERE ${dia('ti.fecha_uso')} BETWEEN $1::date AND $2::date
              AND ($3::int IS NULL OR t.lote_id = $3)
            GROUP BY 1, 2
         )
         SELECT l.nombre_lote AS lote, i.nombre AS insumo, i.unidad,
                coalesce(plan.planificado, 0)::float8 AS planificado, coalesce(uso.usado, 0)::float8 AS usado
           FROM plan FULL JOIN uso USING (lote_id, insumo_id)
           JOIN lotes l ON l.id = lote_id
           JOIN insumos i ON i.id = insumo_id
          ORDER BY l.nombre_lote, i.nombre`,
        params,
      ),
    ]);
    return {
      // Se omiten los insumos inactivos que no tuvieron movimiento en el periodo.
      insumos: (insumos as { estado: string; planificado: number; usado: number; entradas: number; ajustes: number }[])
        .filter((i) => i.estado === 'ACTIVO' || i.planificado || i.usado || i.entradas || i.ajustes),
      por_lote: porLote,
    };
  }

  // -------------------------------------------------- 3. hoja de vida del lote

  async lote(actor: UsuarioSesion, f: FiltroReporteDto) {
    if (!f.lote_id) throw new BadRequestException('Elija un lote para ver su hoja de vida');
    const params = await this.validar(actor, { ...f, curso_id: undefined });
    const [[lote], actividades, sueltas, resumen, sanidad, ambiente] = await Promise.all([
      this.db.query(
        `SELECT l.id, l.codigo_lote, l.nombre_lote, l.ubicacion, l.area_hectareas::float8 AS area_hectareas,
                l.etapa, l.estado, l.cantidad_arboles, l.variedad, l.fecha_siembra::text AS fecha_siembra,
                l.fecha_siembra_estimada,
                CASE WHEN l.fecha_siembra IS NOT NULL THEN ${edadMesesSql('l.fecha_siembra')} END AS edad_meses
           FROM lotes l WHERE l.id = $1`,
        [f.lote_id],
      ),
      this.db.query(
        `SELECT p.id, p.titulo, p.fecha::text AS fecha, p.fecha_fin::text AS fecha_fin, p.estado, p.prioridad,
                tt.nombre_tarea AS tipo, tt.color, r.titulo AS recomendacion,
                coalesce((SELECT json_agg(json_build_object(
                            'nombre', u.nombres || ' ' || u.apellidos, 'situacion', ${SITUACION},
                            'finalizada', ${diaFinalizacion()}::text) ORDER BY u.apellidos, u.nombres)
                            FROM tareas t JOIN usuarios u ON u.id = t.usuario_id
                           WHERE t.planificacion_id = p.id), '[]') AS asignados,
                coalesce((SELECT json_agg(json_build_object(
                            'nombre', i.nombre, 'unidad', i.unidad,
                            'planificado', pi.cantidad_planificada::float8,
                            'usado', (SELECT coalesce(sum(ti.cantidad_usada), 0)::float8
                                        FROM tarea_insumos ti JOIN tareas t ON t.id = ti.tarea_id
                                       WHERE t.planificacion_id = p.id AND ti.insumo_id = i.id)) ORDER BY i.nombre)
                            FROM planificacion_insumos pi JOIN insumos i ON i.id = pi.insumo_id
                           WHERE pi.planificacion_id = p.id), '[]') AS insumos
           FROM planificaciones p
           JOIN tipos_tarea tt ON tt.id = p.tipo_tarea_id
           LEFT JOIN recomendaciones r ON r.id = p.recomendacion_id
          WHERE p.lote_id = $3 AND p.fecha BETWEEN $1::date AND $2::date
            AND ($4::int IS NULL OR p.tipo_tarea_id = $4)
          ORDER BY p.fecha, p.hora_inicio NULLS FIRST, p.id`,
        [...params.slice(0, 3), params[4]],
      ),
      // Tareas antiguas, anteriores al calendario (sin planificación).
      this.db.query(
        `SELECT t.id, t.fecha_inicio::text AS fecha_inicio, t.fecha_fin::text AS fecha_fin,
                tt.nombre_tarea AS tipo, tt.color, u.nombres || ' ' || u.apellidos AS responsable,
                ${SITUACION} AS situacion, t.observacion
           FROM tareas t
           JOIN tipos_tarea tt ON tt.id = t.tipo_tarea_id
           JOIN usuarios u ON u.id = t.usuario_id
          WHERE t.planificacion_id IS NULL AND ${FILTRO_TAREAS}
          ORDER BY ${FECHA_TAREA}, t.id`,
        params,
      ),
      this.db.query(
        `SELECT ${SITUACION} AS situacion, count(*)::int AS n, ${VALIDADA} AS validada FROM tareas t WHERE ${FILTRO_TAREAS} GROUP BY 1, 3`,
        params,
      ),
      // Afectaciones que registró Sanidad en el periodo (vacío mientras no exista su tabla).
      this.sanidad.afectaciones({ lote_id: f.lote_id, desde: f.desde, hasta: f.hasta }),
      // Temperatura y humedad por semana (sensores de Monitoreo ambiental; vacío si no hay).
      this.condiciones.semanas(f.lote_id, f.desde, f.hasta),
    ]);
    if (!lote) throw new NotFoundException('Lote no encontrado');
    return { lote, resumen: contar(resumen), actividades, tareas_sueltas: sueltas, sanidad, ambiente };
  }

  // -------------------------------------------------- 3b. historial (HU02)

  /**
   * Historial de actividades: una fila por tarea (actividad y estudiante) con el
   * tipo, la fecha, el responsable, su situación y el registro que devolvió
   * (uno por planta desde la v11). Filtra por periodo, lote, tipo, curso y texto
   * (título, lote, tipo, estudiante, planta u observación).
   */
  async historial(actor: UsuarioSesion, f: FiltroHistorialDto) {
    const params = await this.validar(actor, f);
    const texto = f.busqueda ? `%${escaparLike(f.busqueda)}%` : null;
    const filas: Record<string, unknown>[] = await this.db.query(
      `SELECT t.id AS tarea_id, t.planificacion_id, coalesce(p.titulo, tt.nombre_tarea) AS actividad,
              tt.nombre_tarea AS tipo, tt.color, tt.app_registro, t.lote_id, l.nombre_lote AS lote,
              t.fecha_inicio::text AS fecha_inicio, ${FECHA_TAREA}::text AS fecha,
              ${diaFinalizacion()}::text AS finalizada, t.estado, ${SITUACION} AS situacion,
              coalesce(p.prioridad::text, 'MEDIA') AS prioridad,
              u.id AS estudiante_id, trim(u.nombres || ' ' || u.apellidos) AS responsable,
              coalesce(p.observacion, t.observacion) AS observacion,
              coalesce((SELECT json_agg(json_build_object(
                          'id', rg.id, 'planta', pl.codigo_planta, 'estado', rg.estado,
                          'fecha', coalesce(rg.fecha_1, (rg.fecha_registro AT TIME ZONE 'America/Guayaquil')::date)::text,
                          'descripcion', rg.descripcion, 'motivo_anulacion', rg.motivo_anulacion)
                          ORDER BY pl.codigo_planta NULLS FIRST, rg.id)
                          FROM registros rg LEFT JOIN plantas pl ON pl.id = rg.planta_id
                         WHERE rg.tarea_id = t.id), '[]') AS registros
         FROM tareas t
         JOIN tipos_tarea tt ON tt.id = t.tipo_tarea_id
         JOIN lotes l ON l.id = t.lote_id
         JOIN usuarios u ON u.id = t.usuario_id
         LEFT JOIN planificaciones p ON p.id = t.planificacion_id
        WHERE ${FILTRO_TAREAS}
          AND ($6::text IS NULL OR concat_ws(' ', p.titulo, tt.nombre_tarea, l.nombre_lote, l.codigo_lote,
                 u.nombres, u.apellidos, p.observacion, t.observacion) ILIKE $6
               OR EXISTS (SELECT 1 FROM registros rg JOIN plantas pl ON pl.id = rg.planta_id
                           WHERE rg.tarea_id = t.id AND pl.codigo_planta ILIKE $6))
        ORDER BY ${FECHA_TAREA} DESC, t.id DESC
        LIMIT 501`,
      [...params, texto],
    );
    const limitado = filas.length > 500;
    return { limitado, filas: filas.slice(0, 500) };
  }

  // -------------------------------------------------- 4. estudiantes

  /**
   * Desempeño por estudiante. El docente ve a los estudiantes de sus cursos
   * (o del curso elegido); el administrador, a todos los que tuvieron tareas.
   */
  async estudiantes(actor: UsuarioSesion, f: FiltroReporteDto) {
    const params = await this.validar(actor, f);
    const filas: {
      id: number; nombres: string; apellidos: string; cedula: string; carrera: string | null;
      situacion: Situacion | null; n: number; validada: boolean | null;
    }[] = await this.db.query(
        `WITH alcance AS (
           SELECT u.id FROM usuarios u
            WHERE CASE WHEN $4::int IS NOT NULL
                         THEN EXISTS (SELECT 1 FROM curso_estudiantes ce WHERE ce.curso_id = $4 AND ce.estudiante_id = u.id)
                       WHEN $6 THEN EXISTS (SELECT 1 FROM tareas t WHERE t.usuario_id = u.id AND ${FILTRO_TAREAS})
                       ELSE EXISTS (SELECT 1 FROM curso_estudiantes ce JOIN cursos c ON c.id = ce.curso_id
                                     WHERE c.docente_id = $7 AND ce.estudiante_id = u.id) END
         )
         SELECT u.id, u.nombres, u.apellidos, u.cedula, ca.nombre AS carrera, s.situacion, coalesce(s.n, 0)::int AS n, s.validada
           FROM alcance a
           JOIN usuarios u ON u.id = a.id
           LEFT JOIN carreras ca ON ca.id = u.carrera_id
           LEFT JOIN LATERAL (
             SELECT ${SITUACION} AS situacion, count(*)::int AS n, ${VALIDADA} AS validada
               FROM tareas t WHERE t.usuario_id = u.id AND ${FILTRO_TAREAS}
              GROUP BY 1, 3
           ) s ON true
          ORDER BY u.apellidos, u.nombres`,
        [...params, esAdmin(actor), actor.sub],
      );
    return agrupar(
      filas.map((x) => ({ ...x, situacion: (x.situacion ?? 'EN_CURSO') as Situacion, n: x.situacion ? x.n : 0 })),
      'id',
      (x) => ({ id: x.id, nombres: x.nombres, apellidos: x.apellidos, cedula: x.cedula, carrera: x.carrera }),
    );
  }

  // -------------------------------------------------- 5. recomendaciones

  async recomendaciones(actor: UsuarioSesion, f: FiltroReporteDto) {
    const params = await this.validar(actor, { ...f, curso_id: undefined });
    return this.db.query(
      `SELECT r.id, r.titulo, tt.nombre_tarea AS tipo, tt.color, r.prioridad, r.activo, r.fuente,
              (SELECT count(*) FROM planificaciones p
                WHERE p.recomendacion_id = r.id AND p.estado = 'ACTIVA'
                  AND p.fecha BETWEEN $1::date AND $2::date AND ($3::int IS NULL OR p.lote_id = $3))::int AS planificadas,
              (SELECT count(*) FROM planificaciones p
                WHERE p.recomendacion_id = r.id AND p.estado = 'CANCELADA'
                  AND p.fecha BETWEEN $1::date AND $2::date AND ($3::int IS NULL OR p.lote_id = $3))::int AS canceladas,
              (SELECT count(*) FROM recomendaciones_descartadas d
                WHERE d.recomendacion_id = r.id AND d.mes BETWEEN date_trunc('month', $1::date) AND $2::date
                  AND ($3::int IS NULL OR d.lote_id = $3))::int AS descartadas,
              coalesce((SELECT array_agg(m) FROM (
                          SELECT DISTINCT d.motivo AS m FROM recomendaciones_descartadas d
                           WHERE d.recomendacion_id = r.id AND d.motivo IS NOT NULL
                             AND d.mes BETWEEN date_trunc('month', $1::date) AND $2::date
                             AND ($3::int IS NULL OR d.lote_id = $3)
                           LIMIT 5) x), '{}') AS motivos
         FROM recomendaciones r
         JOIN tipos_tarea tt ON tt.id = r.tipo_tarea_id
        ORDER BY r.activo DESC, r.titulo`,
      params.slice(0, 3),
    );
  }
}
