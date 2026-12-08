import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import type { UsuarioSesion } from '../auth/guards/sesion.guard';
import { ConsumoInsumoDto, FiltroPanelDto } from './dto/agronomia.dto';
import { auditar, camposDelTipo, esAdmin, escaparLike, plantasDeActividad, terminadaATiempo } from './comun';
import { CondicionesService } from './condiciones.service';
import { EvidenciasService } from './evidencias.service';
import { ReportesService } from './reportes.service';

/** Fila de SELECT_TAREA (solo se tipan los campos que se usan aquí). */
type TareaCompleta = { id: number; lote_id: number; usuario_id: number; registros: unknown[] } & Record<string, unknown>;

/** Orden de avance de una tarea: no se puede retroceder. */
const ORDEN_ESTADO: Record<string, number> = { PENDIENTE: 0, EN_PROCESO: 1, FINALIZADA: 2 };

/** Una tarea completa para la app que la registra: plantas, insumos, datos a devolver y lo ya registrado. */
const SELECT_TAREA = `
       SELECT t.id, t.estado, t.usuario_id, trim(e.nombres || ' ' || e.apellidos) AS estudiante,
              t.fecha_inicio::text AS fecha_inicio, t.fecha_fin::text AS fecha_fin,
              t.planificacion_id, t.tipo_tarea_id, tt.nombre_tarea AS tipo, tt.color, tt.app_registro,
              t.lote_id, l.nombre_lote AS lote, p.titulo,
              coalesce(p.prioridad, 'MEDIA') AS prioridad,
              CASE WHEN p.id IS NOT NULL THEN ${plantasDeActividad('p.id')}
                   WHEN t.planta_id IS NOT NULL THEN (
                     SELECT json_build_array(json_build_object('id', pl.id, 'codigo_planta', pl.codigo_planta,
                              'fila', pl.fila, 'columna', pl.columna, 'estado_planta', pl.estado_planta))
                       FROM plantas pl WHERE pl.id = t.planta_id)
                   ELSE '[]' END AS plantas,
              ${camposDelTipo('t.tipo_tarea_id')} AS campos,
              (SELECT row_to_json(r) FROM (
                 SELECT rg.id, rg.estado, rg.entero_1, rg.entero_2, rg.entero_3, rg.decimal_1::float8 AS decimal_1,
                        rg.decimal_2::float8 AS decimal_2, rg.texto_1, rg.texto_2, rg.descripcion,
                        rg.fecha_1::text AS fecha_1, rg.fecha_2::text AS fecha_2
                   FROM registros rg WHERE rg.tarea_id = t.id ORDER BY rg.id DESC LIMIT 1) r) AS registro,
              coalesce((SELECT json_agg(r ORDER BY r.codigo_planta NULLS FIRST, r.id) FROM (
                 SELECT rg.id, rg.planta_id, pl.codigo_planta, rg.estado, rg.motivo_anulacion, rg.uuid,
                        rg.fecha_registro, rg.entero_1, rg.entero_2, rg.entero_3,
                        rg.decimal_1::float8 AS decimal_1, rg.decimal_2::float8 AS decimal_2,
                        rg.texto_1, rg.texto_2, rg.descripcion, rg.fecha_1::text AS fecha_1, rg.fecha_2::text AS fecha_2
                   FROM registros rg LEFT JOIN plantas pl ON pl.id = rg.planta_id
                  WHERE rg.tarea_id = t.id) r), '[]') AS registros,
              to_char(p.hora_inicio, 'HH24:MI') AS hora_inicio, to_char(p.hora_fin, 'HH24:MI') AS hora_fin,
              coalesce(p.observacion, t.observacion) AS observacion,
              coalesce((SELECT json_agg(json_build_object('insumo_id', i.id, 'nombre', i.nombre, 'unidad', i.unidad,
                                                          'planificado', pi.cantidad_planificada::float8,
                                                          'usado', ti.cantidad_usada::float8) ORDER BY i.nombre)
                          FROM planificacion_insumos pi
                          JOIN insumos i ON i.id = pi.insumo_id
                          LEFT JOIN tarea_insumos ti ON ti.tarea_id = t.id AND ti.insumo_id = i.id
                         WHERE pi.planificacion_id = p.id), '[]') AS insumos
         FROM tareas t
         JOIN tipos_tarea tt ON tt.id = t.tipo_tarea_id
         JOIN lotes l ON l.id = t.lote_id
         JOIN usuarios e ON e.id = t.usuario_id
         LEFT JOIN planificaciones p ON p.id = t.planificacion_id`;

/**
 * Panel de decisiones rápidas, catálogos y lo que el estudiante hace con sus
 * tareas (cambiar el estado y registrar los insumos que gastó). La app móvil
 * usa estos mismos endpoints para que las reglas del stock estén en un solo lugar.
 */
@Injectable()
export class AgronomiaService {
  constructor(
    private readonly db: DataSource,
    private readonly condiciones: CondicionesService,
    private readonly evidencias: EvidenciasService,
    private readonly reportes: ReportesService,
  ) {}

  // ------------------------------------------------------------------ panel

  /**
   * Panel de decisiones (HU03). Filtros opcionales: lote, tipo de actividad y
   * periodo (por omisión el mes en curso). «Tareas de hoy» y «vencidas» son
   * siempre a la fecha de hoy; el periodo mueve el cumplimiento y los gráficos.
   */
  async panel(actor: UsuarioSesion, f: FiltroPanelDto = {}) {
    const lote = f.lote_id ?? null;
    const tipo = f.tipo_tarea_id ?? null;
    const [{ inicio_mes, fin_mes }] = await this.db.query(
      `SELECT date_trunc('month', current_date)::date::text AS inicio_mes,
              (date_trunc('month', current_date) + interval '1 month - 1 day')::date::text AS fin_mes`,
    );
    const desde: string = f.desde ?? inicio_mes;
    const hasta: string = f.hasta ?? fin_mes;
    const filtroT = `($1::int IS NULL OR t.lote_id = $1) AND ($2::int IS NULL OR t.tipo_tarea_id = $2)`;
    const filtroP = `($1::int IS NULL OR p.lote_id = $1) AND ($2::int IS NULL OR p.tipo_tarea_id = $2)`;
    // Gráficos: mismas cifras que el reporte de cumplimiento con los mismos filtros
    // (valida también el rango: no al revés y como máximo 400 días).
    const cumplimiento = await this.reportes.cumplimiento(actor, {
      desde,
      hasta,
      lote_id: f.lote_id,
      tipo_tarea_id: f.tipo_tarea_id,
    });
    const [[indicadores], alertasAgro, agenda, lotes, semana, ambientales, tendencia, registros] =
      await Promise.all([
        this.db.query(
          `SELECT
             (SELECT count(*) FROM tareas t WHERE t.estado IN ('PENDIENTE', 'EN_PROCESO') AND ${filtroT}
                 AND t.fecha_inicio <= current_date AND coalesce(t.fecha_fin, t.fecha_inicio) >= current_date)::int AS tareas_hoy,
             (SELECT count(*) FROM tareas t WHERE t.estado IN ('PENDIENTE', 'EN_PROCESO') AND ${filtroT}
                 AND t.fecha_fin < current_date)::int AS tareas_vencidas,
             (SELECT count(*) FROM tareas t WHERE t.estado = 'FINALIZADA' AND ${filtroT}
                 AND t.fecha_fin BETWEEN $3::date AND least($4::date, current_date))::int AS finalizadas_mes,
             (SELECT count(*) FROM tareas t WHERE t.estado = 'FINALIZADA' AND ${filtroT}
                 AND t.fecha_fin BETWEEN $3::date AND least($4::date, current_date)
                 AND ${terminadaATiempo('t')})::int AS a_tiempo_mes,
             (SELECT count(*) FROM tareas t WHERE t.estado <> 'CANCELADA' AND ${filtroT}
                 AND t.fecha_fin BETWEEN $3::date AND least($4::date, current_date))::int AS programadas_mes,
             (SELECT count(*) FROM insumos WHERE estado = 'ACTIVO' AND stock_minimo > 0
                 AND stock_actual <= stock_minimo)::int AS insumos_bajo_minimo,
             (SELECT count(*) FROM planificaciones p WHERE p.estado = 'ACTIVA' AND ${filtroP}
                 AND p.fecha BETWEEN current_date AND current_date + 7
                 AND NOT EXISTS (SELECT 1 FROM tareas t WHERE t.planificacion_id = p.id))::int AS sin_asignar,
             (SELECT count(*) FROM registros rg JOIN tareas t ON t.id = rg.tarea_id
               WHERE rg.estado = 'REGISTRADO' AND ${filtroT})::int AS por_revisar`,
          [lote, tipo, desde, hasta],
        ),
        this.db.query(
          `SELECT tipo, nivel, titulo, detalle, referencia_id, lote_id, fecha::text AS fecha
             FROM v_alertas_agro
            WHERE $1::int IS NULL OR lote_id = $1
            ORDER BY CASE nivel WHEN 'ALTA' THEN 0 ELSE 1 END, fecha NULLS LAST
            LIMIT 50`,
          [lote],
        ),
        this.db.query(
          `SELECT p.id, p.titulo, p.fecha::text AS fecha, to_char(p.hora_inicio, 'HH24:MI') AS hora_inicio,
                  to_char(p.hora_fin, 'HH24:MI') AS hora_fin, tt.nombre_tarea AS tipo, tt.color,
                  l.nombre_lote AS lote, p.prioridad,
                  (SELECT count(*)::int FROM tareas t WHERE t.planificacion_id = p.id AND t.estado <> 'CANCELADA') AS asignados,
                  (SELECT count(*)::int FROM tareas t WHERE t.planificacion_id = p.id AND t.estado = 'FINALIZADA') AS finalizadas
             FROM planificaciones p
             JOIN tipos_tarea tt ON tt.id = p.tipo_tarea_id
             JOIN lotes l ON l.id = p.lote_id
            WHERE p.estado = 'ACTIVA' AND p.fecha <= current_date + 1 AND ${filtroP}
              AND coalesce(p.fecha_fin, p.fecha) >= current_date
            ORDER BY p.fecha, CASE p.prioridad WHEN 'ALTA' THEN 0 WHEN 'MEDIA' THEN 1 ELSE 2 END,
                     p.hora_inicio NULLS FIRST LIMIT 20`,
          [lote, tipo],
        ),
        this.db.query(
          `SELECT e.lote_id AS id, e.nombre_lote, e.etapa, e.edad_meses, e.cantidad_arboles,
                  (SELECT max(t.fecha_fin)::text FROM tareas t
                    WHERE t.lote_id = e.lote_id AND t.estado = 'FINALIZADA') AS ultima_actividad,
                  (SELECT count(*)::int FROM tareas t WHERE t.lote_id = e.lote_id
                      AND t.estado IN ('PENDIENTE', 'EN_PROCESO') AND t.fecha_fin < current_date) AS vencidas,
                  (SELECT count(*)::int FROM planificaciones p WHERE p.lote_id = e.lote_id AND p.estado = 'ACTIVA'
                      AND p.fecha BETWEEN current_date AND current_date + 7) AS proximas
             FROM v_lotes_edad e
            WHERE $1::int IS NULL OR e.lote_id = $1
            ORDER BY e.nombre_lote`,
          [lote],
        ),
        this.db.query(
          `SELECT d::date::text AS fecha,
                  (SELECT count(*)::int FROM planificaciones p WHERE p.estado = 'ACTIVA' AND ${filtroP}
                      AND p.fecha <= d::date AND coalesce(p.fecha_fin, p.fecha) >= d::date) AS actividades
             FROM generate_series(current_date, current_date + 6, interval '1 day') AS d`,
          [lote, tipo],
        ),
        // Sensores de Monitoreo ambiental fuera de rango (vacío si su módulo no tiene datos).
        this.condiciones.alertas(),
        // Avance por semana del periodo: tareas que vencían esa semana y cuántas se terminaron.
        this.db.query(
          `SELECT greatest(s::date, $3::date)::text AS semana,
                  count(t.id) FILTER (WHERE t.estado <> 'CANCELADA')::int AS programadas,
                  count(t.id) FILTER (WHERE t.estado = 'FINALIZADA')::int AS terminadas,
                  count(t.id) FILTER (WHERE t.estado = 'FINALIZADA' AND ${terminadaATiempo('t')})::int AS a_tiempo
             FROM generate_series(date_trunc('week', $3::date), $4::date, interval '1 week') AS s
             LEFT JOIN tareas t ON coalesce(t.fecha_fin, t.fecha_inicio) >= greatest(s::date, $3::date)
                               AND coalesce(t.fecha_fin, t.fecha_inicio) <= least(s::date + 6, $4::date)
                               AND ${filtroT}
            GROUP BY s ORDER BY s`,
          [lote, tipo, desde, hasta],
        ),
        // Resultados devueltos por los estudiantes en el periodo, por estado de revisión.
        this.db.query(
          `SELECT rg.estado, count(*)::int AS n
             FROM registros rg JOIN tareas t ON t.id = rg.tarea_id
            WHERE ${filtroT}
              AND coalesce(rg.fecha_1, (rg.fecha_registro AT TIME ZONE 'America/Guayaquil')::date)
                  BETWEEN $3::date AND $4::date
            GROUP BY rg.estado`,
          [lote, tipo, desde, hasta],
        ),
      ]);
    // Las de prioridad alta primero; dentro de cada nivel, las ambientales (son de hoy) delante.
    const alertas = [
      ...(ambientales as { nivel: string; lote_id?: number }[]).filter((a) => !lote || a.lote_id === lote),
      ...(alertasAgro as { nivel: string }[]),
    ].sort((a, b) => (a.nivel === 'ALTA' ? 0 : 1) - (b.nivel === 'ALTA' ? 0 : 1));
    const porEstado = Object.fromEntries((registros as { estado: string; n: number }[]).map((r) => [r.estado, r.n]));
    return {
      filtro: { desde, hasta, lote_id: lote, tipo_tarea_id: tipo },
      indicadores,
      alertas,
      agenda,
      lotes,
      semana,
      graficos: {
        resumen: cumplimiento.resumen,
        por_tipo: cumplimiento.por_tipo,
        por_lote: cumplimiento.por_lote,
        tendencia,
        registros: {
          por_revisar: porEstado.REGISTRADO ?? 0,
          validados: porEstado.VALIDADO ?? 0,
          anulados: porEstado.ANULADO ?? 0,
        },
      },
    };
  }

  // ------------------------------------------------------------- catálogos

  async catalogos(actor: UsuarioSesion) {
    const [tipos, lotes, insumos, cursos] = await Promise.all([
      this.tiposTarea(),
      this.db.query(
        `SELECT e.lote_id AS id, e.codigo_lote, e.nombre_lote, e.etapa, e.edad_meses, e.cantidad_arboles,
                (SELECT count(*)::int FROM plantas p
                  WHERE p.lote_id = e.lote_id AND p.estado_planta <> 'INACTIVA') AS plantas_vivas
           FROM v_lotes_edad e ORDER BY e.nombre_lote`,
      ),
      this.db.query(
        `SELECT id, nombre, categoria, unidad, stock_actual::float8 AS stock_actual
           FROM insumos WHERE estado = 'ACTIVO' ORDER BY nombre`,
      ),
      this.db.query(
        `SELECT c.id, c.nombre, c.periodo, c.paralelo,
                (SELECT count(*)::int FROM curso_estudiantes ce WHERE ce.curso_id = c.id) AS estudiantes
           FROM cursos c WHERE c.activo AND ($1 OR c.docente_id = $2)
          ORDER BY c.periodo DESC, c.nombre`,
        [esAdmin(actor), actor.sub],
      ),
    ]);
    return { tipos, lotes, insumos, cursos };
  }

  /**
   * Tipos de tarea con la app que los registra (Producción o Sanidad) y los
   * datos que el estudiante debe devolver, con su etiqueta. Lo leen también las
   * apps móviles para armar el formulario de registro.
   */
  tiposTarea() {
    return this.db.query(
      `SELECT t.id, t.nombre_tarea AS nombre, t.descripcion, t.color, t.consume_insumos, t.app_registro,
              coalesce((to_jsonb(t) ->> 'fotos_minimas')::int, 0) AS fotos_minimas, -- 0 si la base no tiene la v13
              ${camposDelTipo('t.id')} AS campos
         FROM tipos_tarea t WHERE t.estado = 'ACTIVO' ORDER BY t.nombre_tarea`,
    );
  }

  /** Estudiantes activos para asignar o inscribir (por curso, carrera o búsqueda). */
  estudiantes(busqueda?: string, carreraId?: number, cursoId?: number) {
    const texto = busqueda?.trim() ? `%${escaparLike(busqueda.trim())}%` : null;
    return this.db.query(
      `SELECT u.id, u.cedula, u.nombres, u.apellidos, u.correo, ca.nombre AS carrera
         FROM usuarios u
         JOIN roles r ON r.id = u.rol_id
         LEFT JOIN carreras ca ON ca.id = u.carrera_id
        WHERE u.activo AND r.nombre_rol = 'ESTUDIANTE'
          AND ($1::text IS NULL OR u.nombres || ' ' || u.apellidos ILIKE $1 OR u.cedula ILIKE $1 OR u.correo ILIKE $1)
          AND ($2::int IS NULL OR u.carrera_id = $2)
          AND ($3::int IS NULL OR EXISTS (SELECT 1 FROM curso_estudiantes ce
                                           WHERE ce.curso_id = $3 AND ce.estudiante_id = u.id))
        ORDER BY u.apellidos, u.nombres
        LIMIT CASE WHEN $3::int IS NULL THEN 50 ELSE 500 END`,
      [texto, carreraId ?? null, cursoId ?? null],
    );
  }

  // --------------------------------------------------------- tareas propias

  /**
   * Tareas del usuario: las de hoy, las próximas y las vencidas sin terminar.
   * Cada una llega completa para la app que la registra: plantas, insumos,
   * datos a devolver (con su etiqueta) y lo que ya se registró.
   */
  async misTareas(actor: UsuarioSesion) {
    const tareas: TareaCompleta[] = await this.db.query(
      `${SELECT_TAREA}
        WHERE t.usuario_id = $1 AND t.estado <> 'CANCELADA'
          AND (t.estado <> 'FINALIZADA' OR t.fecha_fin >= current_date - 7)
          AND (t.fecha_inicio IS NULL OR t.fecha_inicio <= current_date + 14)
        ORDER BY t.fecha_inicio NULLS LAST, p.hora_inicio NULLS FIRST, t.id`,
      [actor.sub],
    );
    // Fotos de evidencia (v13): mínimo, cuántas cuentan y la lista de cada tarea.
    return this.conMapa(await this.evidencias.adjuntarATareas(tareas));
  }

  /**
   * Mapa del lote de cada tarea (v14, pedido de Producción): el rectángulo del
   * lote y todas sus plantas con posición y estado, para que la app pinte las de
   * la actividad (plantas[]) y deje opacas las demás. Va dentro de mis-tareas para
   * que funcione sin conexión. null = lote sin cuadrícula (anterior a los terrenos).
   */
  private async conMapa<T extends { lote_id: number }>(tareas: T[]) {
    const lotes = [...new Set(tareas.map((t) => t.lote_id))];
    if (!lotes.length) return tareas.map((t) => ({ ...t, mapa: null }));
    const filas: { id: number; mapa: unknown }[] = await this.db.query(
      `SELECT l.id, json_build_object(
                'fila_inicio', l.fila_inicio, 'fila_fin', l.fila_fin,
                'col_inicio', l.col_inicio, 'col_fin', l.col_fin,
                'plantas', coalesce((SELECT json_agg(json_build_object('id', pl.id, 'codigo_planta', pl.codigo_planta,
                                       'fila', pl.fila, 'columna', pl.columna, 'estado_planta', pl.estado_planta)
                                     ORDER BY pl.fila, pl.columna)
                                      FROM plantas pl WHERE pl.lote_id = l.id AND pl.fila IS NOT NULL), '[]')) AS mapa
         FROM lotes l
        WHERE l.id = ANY($1) AND l.fila_inicio IS NOT NULL`,
      [lotes],
    );
    const porLote = new Map(filas.map((f) => [f.id, f.mapa]));
    return tareas.map((t) => ({ ...t, mapa: porLote.get(t.lote_id) ?? null }));
  }

  /**
   * Una tarea con el mismo detalle que «mis tareas» (la usan las apps de
   * Producción y Sanidad para comprobar la tarea antes de registrarla).
   * Solo la ve su estudiante o quien gestiona actividades.
   */
  async tarea(actor: UsuarioSesion, id: number) {
    const [tarea]: TareaCompleta[] = await this.db.query(`${SELECT_TAREA} WHERE t.id = $1`, [id]);
    if (!tarea) throw new NotFoundException('Tarea no encontrada');
    if (tarea.usuario_id !== actor.sub && !actor.permisos.includes('AGRO_ACTIVIDADES')) {
      throw new ForbiddenException('Esta tarea no está asignada a ti');
    }
    const [completa] = await this.conMapa(await this.evidencias.adjuntarATareas([tarea]));
    return completa;
  }

  /** La tarea si es del usuario o si este puede gestionar actividades. */
  private async tareaAccesible(m: EntityManager | DataSource, actor: UsuarioSesion, id: number) {
    const [tarea] = await m.query(`SELECT id, usuario_id, estado FROM tareas WHERE id = $1`, [id]);
    if (!tarea) throw new NotFoundException('Tarea no encontrada');
    if (tarea.usuario_id !== actor.sub && !actor.permisos.includes('AGRO_ACTIVIDADES')) {
      throw new ForbiddenException('Esta tarea no está asignada a ti');
    }
    if (tarea.estado === 'CANCELADA') throw new BadRequestException('La tarea fue cancelada');
    return tarea as { id: number; usuario_id: number; estado: string };
  }

  /**
   * Avanza el estado de la tarea. `fechaFinalizacion` (opcional) es cuándo se
   * terminó de verdad, para las apps que sincronizan sin conexión; si no llega,
   * la base guarda la hora actual.
   */
  async cambiarEstado(actor: UsuarioSesion, id: number, estado: string, fechaFinalizacion?: string) {
    if (fechaFinalizacion && estado !== 'FINALIZADA') {
      throw new BadRequestException('fecha_finalizacion solo se envía al finalizar la tarea');
    }
    if (fechaFinalizacion && Date.parse(fechaFinalizacion) > Date.now() + 5 * 60_000) {
      throw new BadRequestException('fecha_finalizacion no puede ser futura');
    }
    return this.db.transaction(async (m) => {
      const tarea = await this.tareaAccesible(m, actor, id);
      if (ORDEN_ESTADO[estado] < ORDEN_ESTADO[tarea.estado]) {
        throw new BadRequestException('Una tarea no puede volver a un estado anterior');
      }
      if (estado !== tarea.estado) {
        // v13: no se finaliza sin el mínimo de fotos de evidencia (422 con tarea_id, tiene y minimo).
        if (estado === 'FINALIZADA') await this.evidencias.exigirMinimo(m, id);
        // Sin fecha, fecha_finalizacion la registra el trigger trg_tareas_fecha_finalizacion.
        await m.query(`UPDATE tareas SET estado = $2, fecha_finalizacion = $3 WHERE id = $1`, [
          id,
          estado,
          fechaFinalizacion ?? null,
        ]);
        await auditar(m, actor, {
          tabla: 'tareas', accion: 'UPDATE', registroId: id,
          descripcion: `Estado de la tarea: ${tarea.estado} → ${estado}`
            + (fechaFinalizacion ? ` (terminada el ${fechaFinalizacion})` : ''),
        });
      }
      return { id, estado };
    });
  }

  /**
   * Registra (o corrige) cuánto se gastó de un insumo en la tarea y mueve el
   * stock por la diferencia, dejando el movimiento en el historial.
   */
  async registrarConsumo(actor: UsuarioSesion, id: number, dto: ConsumoInsumoDto) {
    return this.db.transaction(async (m) => {
      const tarea = await this.tareaAccesible(m, actor, id);
      const [insumo] = await m.query(
        `SELECT id, nombre, unidad, estado, stock_actual::float8 AS stock FROM insumos WHERE id = $1 FOR UPDATE`,
        [dto.insumo_id],
      );
      if (!insumo) throw new NotFoundException('Insumo no encontrado');

      const [previo] = await m.query(
        `SELECT id, coalesce(cantidad_usada, 0)::float8 AS usado FROM tarea_insumos
          WHERE tarea_id = $1 AND insumo_id = $2`,
        [id, dto.insumo_id],
      );
      const diferencia = Math.round((dto.cantidad_usada - (previo?.usado ?? 0)) * 100) / 100;
      // Reenviar la misma cantidad (sincronización sin conexión) siempre se acepta: no cambia nada.
      if (diferencia !== 0) await this.validarCambioConsumo(m, actor, tarea, insumo, diferencia);
      if (diferencia > insumo.stock) {
        throw new BadRequestException(
          `No hay stock suficiente de ${insumo.nombre}: quedan ${insumo.stock} ${insumo.unidad}`,
        );
      }

      const [{ id: tareaInsumoId }] = await m.query(
        `INSERT INTO tarea_insumos (tarea_id, insumo_id, cantidad_usada, registrado_por, fecha_uso)
         VALUES ($1, $2, $3, $4, now())
         ON CONFLICT (tarea_id, insumo_id)
         DO UPDATE SET cantidad_usada = EXCLUDED.cantidad_usada, registrado_por = EXCLUDED.registrado_por,
                       fecha_uso = now()
         RETURNING id`,
        [id, dto.insumo_id, dto.cantidad_usada, actor.sub],
      );
      if (diferencia !== 0) {
        await m.query(`UPDATE insumos SET stock_actual = stock_actual - $2 WHERE id = $1`, [
          dto.insumo_id,
          diferencia,
        ]);
        await m.query(
          `INSERT INTO movimientos_insumo (insumo_id, tipo, cantidad, tarea_insumo_id, usuario_id, observacion)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [
            dto.insumo_id, diferencia > 0 ? 'SALIDA' : 'ENTRADA', Math.abs(diferencia), tareaInsumoId,
            actor.sub, previo ? `Corrección del consumo de la tarea ${id}` : `Consumo en la tarea ${id}`,
          ],
        );
      }
      await auditar(m, actor, {
        tabla: 'tarea_insumos', accion: previo ? 'UPDATE' : 'INSERT', registroId: tareaInsumoId,
        descripcion: previo
          ? `Tarea ${id}: consumo de ${insumo.nombre} corregido de ${previo.usado} a ${dto.cantidad_usada} ${insumo.unidad}`
          : `Tarea ${id}: consumo de ${dto.cantidad_usada} ${insumo.unidad} de ${insumo.nombre}`,
      });
      return { tarea_id: id, insumo_id: dto.insumo_id, cantidad_usada: dto.cantidad_usada };
    });
  }

  /**
   * Reglas para cambiar el consumo de una tarea:
   *  - El tipo de actividad debe consumir insumos, salvo que la actividad los haya planificado.
   *  - Un insumo inactivo no se puede usar más (sí se puede bajar o corregir a la baja).
   *  - Una tarea finalizada cuyos registros ya revisó el docente (ninguno por revisar) queda
   *    cerrada para el estudiante; el docente sí puede corregirla.
   */
  private async validarCambioConsumo(
    m: EntityManager,
    actor: UsuarioSesion,
    tarea: { id: number; estado: string },
    insumo: { id: number; nombre: string; estado: string },
    diferencia: number,
  ) {
    const [info]: { consume_insumos: boolean; tipo: string; planificado: boolean; por_revisar: number }[] =
      await m.query(
        `SELECT tt.consume_insumos, tt.nombre_tarea AS tipo,
                EXISTS (SELECT 1 FROM planificacion_insumos pi
                         WHERE pi.planificacion_id = t.planificacion_id AND pi.insumo_id = $2) AS planificado,
                (SELECT count(*)::int FROM registros r
                  WHERE r.tarea_id = t.id AND r.estado = 'REGISTRADO') AS por_revisar
           FROM tareas t JOIN tipos_tarea tt ON tt.id = t.tipo_tarea_id
          WHERE t.id = $1`,
        [tarea.id, insumo.id],
      );
    if (diferencia > 0 && info && !info.consume_insumos && !info.planificado) {
      throw new BadRequestException(`Las actividades de ${info.tipo} no usan insumos`);
    }
    if (diferencia > 0 && insumo.estado !== 'ACTIVO') {
      throw new BadRequestException(`El insumo ${insumo.nombre} está inactivo y ya no se puede usar`);
    }
    if (
      tarea.estado === 'FINALIZADA' && info && info.por_revisar === 0
      && !actor.permisos.includes('AGRO_ACTIVIDADES')
    ) {
      throw new BadRequestException(
        'La tarea ya está terminada y revisada: pide a tu docente que corrija el consumo',
      );
    }
  }
}
