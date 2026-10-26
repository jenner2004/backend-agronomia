import { Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';

/** Filtro de afectaciones: por lote, por actividad (sus tareas) o por periodo de detección. */
export interface FiltroAfectaciones {
  lote_id?: number;
  planificacion_id?: number;
  desde?: string;
  hasta?: string;
}

export interface Afectacion {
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
  severidad: string | null;
  observacion: string | null;
  estado: string | null;
  fecha_resolucion: string | null;
  /** Sin resolver y no anulada. */
  activa: boolean;
  registrado_por: string | null;
}

/** Errores de Postgres cuando la tabla de Abad no existe o tiene otras columnas. */
const SIN_TABLA = new Set(['42P01', '42703']);

/**
 * Afectaciones fitosanitarias que registra el módulo Sanidad (Abad) en su
 * tabla `fito_afectaciones`, según el contrato acordado: el ERP solo las lee.
 * Mientras la tabla no exista (o no siga el contrato) responde
 * `disponible: false` y una lista vacía, sin fallar.
 */
@Injectable()
export class SanidadService {
  private readonly log = new Logger(SanidadService.name);

  constructor(private readonly db: DataSource) {}

  async afectaciones(f: FiltroAfectaciones): Promise<{ disponible: boolean; afectaciones: Afectacion[] }> {
    const [{ existe }] = await this.db.query(
      `SELECT to_regclass('public.fito_afectaciones') IS NOT NULL
              AND to_regclass('public.fito_catalogo') IS NOT NULL AS existe`,
    );
    if (!existe) return { disponible: false, afectaciones: [] };
    try {
      const afectaciones: Afectacion[] = await this.db.query(
        `SELECT a.id, a.tarea_id, a.planta_id, pl.codigo_planta, pl.fila, pl.columna,
                pl.lote_id, l.nombre_lote AS lote, c.tipo, c.nombre_comun AS nombre,
                a.fecha_deteccion::date::text AS fecha_deteccion, a.severidad, a.observacion, a.estado::text AS estado,
                a.fecha_resolucion::date::text AS fecha_resolucion,
                (a.fecha_resolucion IS NULL AND a.estado::text IS DISTINCT FROM 'ANULADO') AS activa,
                trim(u.nombres || ' ' || u.apellidos) AS registrado_por
           FROM fito_afectaciones a
           JOIN plantas pl ON pl.id = a.planta_id
           JOIN lotes l ON l.id = pl.lote_id
           LEFT JOIN fito_catalogo c ON c.id = a.catalogo_id
           LEFT JOIN usuarios u ON u.id = a.registrado_por
          WHERE ($1::int IS NULL OR pl.lote_id = $1)
            AND ($2::int IS NULL OR a.tarea_id IN (SELECT t.id FROM tareas t WHERE t.planificacion_id = $2))
            AND ($3::date IS NULL OR a.fecha_deteccion::date >= $3::date)
            AND ($4::date IS NULL OR a.fecha_deteccion::date <= $4::date)
          ORDER BY a.fecha_deteccion DESC, a.id DESC
          LIMIT 1000`,
        [f.lote_id ?? null, f.planificacion_id ?? null, f.desde ?? null, f.hasta ?? null],
      );
      return { disponible: true, afectaciones };
    } catch (e) {
      const codigo = (e as { driverError?: { code?: string } }).driverError?.code;
      if (!codigo || !SIN_TABLA.has(codigo)) throw e;
      this.log.warn(`fito_afectaciones no sigue el contrato: ${(e as Error).message}`);
      return { disponible: false, afectaciones: [] };
    }
  }
}
