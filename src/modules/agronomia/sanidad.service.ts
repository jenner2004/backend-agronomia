import { Injectable, Logger } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import type { UsuarioSesion } from '../auth/guards/sesion.guard';
import { auditar } from './comun';
import { EvidenciasService, type Foto } from './evidencias.service';

/** Filtro de afectaciones: por lote, por actividad (sus tareas) o por periodo de detección. */
export interface FiltroAfectaciones {
  lote_id?: number;
  planificacion_id?: number;
  desde?: string;
  hasta?: string;
}

export type EstadoAfectacion = 'ABIERTA' | 'EN_SEGUIMIENTO' | 'RESUELTA' | 'ANULADA';

/** Tratamiento o seguimiento de una afectación. */
export interface EventoAfectacion {
  id: number;
  tipo_evento: 'TRATAMIENTO' | 'SEGUIMIENTO';
  fecha: string;
  tarea_id: number | null;
  insumo: string | null;
  dosis: number | null;
  dosis_unidad: string | null;
  resultado: string | null;
  severidad: string | null;
  observacion: string | null;
  estado: string;
  registrado_por: string | null;
  /** Fotos de evidencia del evento (v13). */
  fotos?: Foto[];
}

export interface Afectacion {
  /** id de la DETECCION en fito_afectaciones. */
  id: number;
  tarea_id: number | null;
  planta_id: number;
  codigo_planta: string;
  fila: number | null;
  columna: number | null;
  lote_id: number;
  lote: string;
  tipo: string | null;
  nombre: string | null;
  fecha_deteccion: string;
  /** La última que registró Sanidad (la inicial puede cambiar en un seguimiento). */
  severidad: string | null;
  observacion: string | null;
  estado: EstadoAfectacion;
  /** REGISTRADO / VALIDADO / ANULADO de la detección. */
  estado_registro: string;
  fecha_resolucion: string | null;
  fecha_ultimo_evento: string;
  ultimo_resultado: string | null;
  tratamientos: number;
  /** Abierta o en seguimiento. */
  activa: boolean;
  registrado_por: string | null;
  eventos: EventoAfectacion[];
  /** Fotos de la detección (v13). */
  fotos?: Foto[];
}

/** Reinspección sugerida de una afectación activa (va con las sugerencias del calendario). */
export interface Reinspeccion {
  origen: 'REINSPECCION';
  afectacion_id: number;
  lote_id: number;
  lote: string;
  planta_id: number;
  codigo_planta: string;
  nombre: string | null;
  severidad: string;
  dias: number;
  fecha_ultimo_evento: string;
  fecha: string;
  /** Ya pasó la fecha sugerida (se muestra hoy). */
  atrasada: boolean;
  tipo_tarea_id: number;
  tipo: string;
  color: string | null;
  prioridad: 'ALTA' | 'MEDIA' | 'BAJA';
  titulo: string;
  descripcion: string;
}

/** Errores de Postgres cuando lo de Sanidad no existe o no sigue el contrato. */
const SIN_TABLA = new Set(['42P01', '42703', '42883']);

/** El tipo de tarea con que se reinspecciona (lo crea el script SQL v9). */
const TIPO_INSPECCION = 'Inspeccion Fitosanitaria';

const PRIORIDAD_SEVERIDAD = { SEVERA: 'ALTA', MODERADA: 'MEDIA', LEVE: 'BAJA' } as const;

/**
 * Afectaciones fitosanitarias que registra el módulo Sanidad (Abad) en su
 * bitácora `fito_afectaciones`, leídas de su vista `v_fito_afectaciones_estado`
 * (contrato en sql/contrato_sanidad_referencia.sql): el ERP solo las lee.
 * Mientras no existan (o no sigan el contrato) responde `disponible: false` y
 * una lista vacía, sin fallar.
 */
@Injectable()
export class SanidadService {
  private readonly log = new Logger(SanidadService.name);

  constructor(
    private readonly db: DataSource,
    private readonly evidencias: EvidenciasService,
  ) {}

  private async existe(m: EntityManager | DataSource = this.db) {
    const [{ existe }] = await m.query(
      `SELECT to_regclass('public.v_fito_afectaciones_estado') IS NOT NULL
              AND to_regclass('public.fito_afectaciones') IS NOT NULL
              AND to_regclass('public.fito_catalogo') IS NOT NULL AS existe`,
    );
    return existe as boolean;
  }

  /** Ejecuta la consulta; si lo de Sanidad no sigue el contrato devuelve null. */
  private async leer<T>(consulta: () => Promise<T>): Promise<T | null> {
    try {
      return await consulta();
    } catch (e) {
      const codigo = (e as { driverError?: { code?: string } }).driverError?.code;
      if (!codigo || !SIN_TABLA.has(codigo)) throw e;
      this.log.warn(`Las tablas de Sanidad no siguen el contrato: ${(e as Error).message}`);
      return null;
    }
  }

  async afectaciones(f: FiltroAfectaciones): Promise<{ disponible: boolean; afectaciones: Afectacion[] }> {
    if (!(await this.existe())) return { disponible: false, afectaciones: [] };
    const afectaciones = await this.leer<Afectacion[]>(() =>
      this.db.query(
        `SELECT v.afectacion_id AS id, v.tarea_id, v.planta_id, pl.codigo_planta, pl.fila, pl.columna,
                pl.lote_id, l.nombre_lote AS lote, c.tipo, c.nombre_comun AS nombre,
                (v.fecha_deteccion AT TIME ZONE 'America/Guayaquil')::date::text AS fecha_deteccion,
                v.severidad::text AS severidad, v.observacion, v.estado_afectacion::text AS estado,
                v.estado_registro::text AS estado_registro,
                (v.fecha_resolucion AT TIME ZONE 'America/Guayaquil')::date::text AS fecha_resolucion,
                (v.fecha_ultimo_evento AT TIME ZONE 'America/Guayaquil')::date::text AS fecha_ultimo_evento,
                v.ultimo_resultado::text AS ultimo_resultado, v.tratamientos::int AS tratamientos,
                v.estado_afectacion::text IN ('ABIERTA', 'EN_SEGUIMIENTO') AS activa,
                trim(u.nombres || ' ' || u.apellidos) AS registrado_por,
                coalesce((
                  SELECT json_agg(json_build_object(
                           'id', e.id, 'tipo_evento', e.tipo_evento,
                           'fecha', (e.fecha AT TIME ZONE 'America/Guayaquil')::date,
                           'tarea_id', e.tarea_id, 'insumo', i.nombre, 'dosis', e.dosis::float8,
                           'dosis_unidad', e.dosis_unidad, 'resultado', e.resultado, 'severidad', e.severidad,
                           'observacion', e.observacion, 'estado', e.estado,
                           'registrado_por', trim(ue.nombres || ' ' || ue.apellidos))
                         ORDER BY e.fecha, e.id)
                    FROM fito_afectaciones e
                    LEFT JOIN insumos i ON i.id = e.insumo_id
                    LEFT JOIN usuarios ue ON ue.id = e.registrado_por
                   WHERE e.afectacion_id = v.afectacion_id), '[]') AS eventos
           FROM v_fito_afectaciones_estado v
           JOIN plantas pl ON pl.id = v.planta_id
           JOIN lotes l ON l.id = pl.lote_id
           LEFT JOIN fito_catalogo c ON c.id = v.catalogo_id
           LEFT JOIN usuarios u ON u.id = v.registrado_por
          WHERE ($1::int IS NULL OR pl.lote_id = $1)
            AND ($2::int IS NULL OR EXISTS (
                  SELECT 1 FROM tareas t
                   WHERE t.planificacion_id = $2
                     AND (t.id = v.tarea_id OR t.id IN (SELECT e.tarea_id FROM fito_afectaciones e
                                                         WHERE e.afectacion_id = v.afectacion_id))))
            AND ($3::date IS NULL OR (v.fecha_deteccion AT TIME ZONE 'America/Guayaquil')::date >= $3::date)
            AND ($4::date IS NULL OR (v.fecha_deteccion AT TIME ZONE 'America/Guayaquil')::date <= $4::date)
          ORDER BY v.fecha_deteccion DESC, v.afectacion_id DESC
          LIMIT 1000`,
        [f.lote_id ?? null, f.planificacion_id ?? null, f.desde ?? null, f.hasta ?? null],
      ),
    );
    if (!afectaciones) return { disponible: false, afectaciones: [] };
    // Fotos de evidencia (v13) de la detección y de cada tratamiento o seguimiento.
    const fotos = await this.evidencias.deEventos(afectaciones.flatMap((a) => [a.id, ...a.eventos.map((e) => e.id)]));
    for (const a of afectaciones) {
      a.fotos = fotos.get(a.id) ?? [];
      for (const e of a.eventos) e.fotos = fotos.get(e.id) ?? [];
    }
    return { disponible: true, afectaciones };
  }

  /**
   * Reinspecciones sugeridas entre `desde` y `hasta`: cada afectación abierta
   * o en seguimiento se sugiere revisar N días después de su último evento
   * (N según su severidad, en reinspeccion_dias). Si ya pasó, se sugiere hoy.
   * Deja de sugerirse mientras haya una inspección de esa planta planificada
   * desde el último evento y aún por hacer, o cuando Sanidad la resuelve.
   */
  async reinspecciones(desde: string, hasta: string, loteId?: number): Promise<Reinspeccion[]> {
    if (!(await this.existe())) return [];
    const filas = await this.leer<Reinspeccion[]>(() =>
      this.db.query(
        `WITH activas AS (
           SELECT v.afectacion_id, v.planta_id, pl.codigo_planta, pl.lote_id, l.nombre_lote AS lote,
                  c.nombre_comun AS nombre, v.severidad::text AS severidad, r.dias,
                  (v.fecha_ultimo_evento AT TIME ZONE 'America/Guayaquil')::date AS ultimo,
                  ((v.fecha_ultimo_evento AT TIME ZONE 'America/Guayaquil')::date + r.dias) AS sugerida
             FROM v_fito_afectaciones_estado v
             JOIN plantas pl ON pl.id = v.planta_id
             JOIN lotes l ON l.id = pl.lote_id AND l.estado = 'ACTIVO'
             JOIN reinspeccion_dias r ON r.severidad = v.severidad::text
             LEFT JOIN fito_catalogo c ON c.id = v.catalogo_id
            WHERE v.estado_afectacion::text IN ('ABIERTA', 'EN_SEGUIMIENTO')
              AND pl.estado_planta <> 'INACTIVA'
              AND ($3::int IS NULL OR pl.lote_id = $3)
         )
         SELECT 'REINSPECCION' AS origen, a.afectacion_id, a.lote_id, a.lote, a.planta_id, a.codigo_planta,
                a.nombre, a.severidad, a.dias, a.ultimo::text AS fecha_ultimo_evento,
                greatest(a.sugerida, current_date)::text AS fecha, a.sugerida < current_date AS atrasada,
                tt.id AS tipo_tarea_id, tt.nombre_tarea AS tipo, tt.color
           FROM activas a
           JOIN tipos_tarea tt ON tt.nombre_tarea = $4 AND tt.estado = 'ACTIVO'
          WHERE greatest(a.sugerida, current_date) BETWEEN $1::date AND $2::date
            AND NOT EXISTS (
                  SELECT 1 FROM planificaciones p
                    JOIN planificacion_plantas pp ON pp.planificacion_id = p.id
                   WHERE pp.planta_id = a.planta_id AND p.tipo_tarea_id = tt.id
                     AND p.estado = 'ACTIVA' AND p.fecha >= a.ultimo
                     -- Si ya pasó y se terminó sin que Sanidad registrara el seguimiento, se vuelve a sugerir.
                     AND (coalesce(p.fecha_fin, p.fecha) >= current_date
                          OR EXISTS (SELECT 1 FROM tareas t WHERE t.planificacion_id = p.id
                                        AND t.estado IN ('PENDIENTE', 'EN_PROCESO'))))
          ORDER BY greatest(a.sugerida, current_date),
                   CASE a.severidad WHEN 'SEVERA' THEN 0 WHEN 'MODERADA' THEN 1 ELSE 2 END, a.codigo_planta`,
        [desde, hasta, loteId ?? null, TIPO_INSPECCION],
      ),
    );
    return (filas ?? []).map((r) => ({
      ...r,
      prioridad: PRIORIDAD_SEVERIDAD[r.severidad as keyof typeof PRIORIDAD_SEVERIDAD] ?? 'MEDIA',
      titulo: `Reinspección de ${r.codigo_planta}${r.nombre ? ` (${r.nombre})` : ''}`,
      descripcion:
        `Afectación ${r.severidad.toLowerCase()} sin resolver: último registro de Sanidad el ` +
        `${r.fecha_ultimo_evento.split('-').reverse().join('/')}; se reinspecciona cada ${r.dias} días.`,
    }));
  }

  // ------------------------------------------- días de reinspección (docente)

  diasReinspeccion() {
    return this.db.query(
      `SELECT severidad, dias FROM reinspeccion_dias
        ORDER BY CASE severidad WHEN 'LEVE' THEN 0 WHEN 'MODERADA' THEN 1 ELSE 2 END`,
    ) as Promise<{ severidad: string; dias: number }[]>;
  }

  async guardarDiasReinspeccion(actor: UsuarioSesion, dias: { severidad: string; dias: number }[]) {
    await this.db.transaction(async (m) => {
      const antes: { severidad: string; dias: number }[] = await m.query(
        `SELECT severidad, dias FROM reinspeccion_dias FOR UPDATE`,
      );
      const cambios = dias.filter((d) => antes.find((a) => a.severidad === d.severidad)?.dias !== d.dias);
      for (const d of cambios) {
        await m.query(
          `INSERT INTO reinspeccion_dias (severidad, dias) VALUES ($1, $2)
           ON CONFLICT (severidad) DO UPDATE SET dias = EXCLUDED.dias`,
          [d.severidad, d.dias],
        );
      }
      if (cambios.length) {
        await auditar(m, actor, {
          tabla: 'reinspeccion_dias', accion: 'UPDATE', registroId: null,
          descripcion: `Días de reinspección: ${cambios
            .map((d) => `${d.severidad} ${antes.find((a) => a.severidad === d.severidad)?.dias ?? '—'} → ${d.dias}`)
            .join('; ')}`,
        });
      }
    });
    return this.diasReinspeccion();
  }
}
