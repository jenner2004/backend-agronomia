import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { DataSource } from 'typeorm';

/**
 * Condiciones ambientales de los lotes, leídas de las tablas del módulo de
 * Monitoreo ambiental (Pallaroso): `dispositivos` (cada ESP32 y su lote),
 * `sensores` (tipo y rango) y `lecturas`. El ERP solo las lee: no escribe ni
 * cambia los rangos (eso es de su módulo).
 *
 * Igual que su módulo, solo cuentan TEMPERATURA y HUMEDAD (del suelo). Las
 * lecturas llegan cuando la app del celular recupera internet, así que no son
 * en tiempo real: cada valor va con su fecha y las alertas solo usan lecturas
 * de los últimos DIAS_RECIENTE días.
 *
 * Si las tablas no existen o no tienen las columnas esperadas responde
 * `disponible: false` y listas vacías, sin fallar.
 */
export const TIPOS_AMBIENTALES = ['TEMPERATURA', 'HUMEDAD'] as const;
export type TipoAmbiental = (typeof TIPOS_AMBIENTALES)[number];

/** Una lectura cuenta para las alertas si tiene como mucho estos días. */
export const DIAS_RECIENTE = 3;

/** NORMAL = dentro del rango; SIN_RANGO = el sensor no tiene mínimo ni máximo. */
export type EstadoLectura =
  'NORMAL' | 'BAJO' | 'ALTO' | 'SIN_RANGO' | 'SIN_DATOS';

export interface SensorLote {
  id: number;
  /** TEMPERATURA y HUMEDAD en el lote y las alertas; la pantalla de sensores trae también PH y LUMINOSIDAD. */
  tipo: string;
  unidad: string | null;
  umbral_min: number | null;
  umbral_max: number | null;
  dispositivo_id: number;
  dispositivo: string;
  lote_id: number;
  lote: string;
  /** Última lectura (null si el sensor aún no tiene). */
  valor: number | null;
  fecha: string | null;
  horas: number | null;
  /** La última lectura tiene como mucho DIAS_RECIENTE días. */
  reciente: boolean;
  estado: EstadoLectura;
}

export interface DiaSerie {
  dia: string;
  promedio: number;
  minimo: number;
  maximo: number;
  lecturas: number;
}

export interface SemanaCondiciones {
  /** Lunes de la semana (hora de Ecuador). */
  semana: string;
  tipo: TipoAmbiental;
  unidad: string | null;
  promedio: number;
  minimo: number;
  maximo: number;
  lecturas: number;
  /** Lecturas fuera del rango de su sensor. */
  fuera_rango: number;
}

export interface AlertaAmbiental {
  tipo: 'SENSOR_FUERA_RANGO';
  nivel: 'ALTA' | 'MEDIA';
  titulo: string;
  detalle: string;
  referencia_id: number;
  lote_id: number;
  fecha: string | null;
  variable: TipoAmbiental;
  estado: 'BAJO' | 'ALTO';
  /** Tipo de tarea sugerido (Riego si la humedad del suelo está baja). */
  tipo_tarea_id: number | null;
}

const ZONA = `'America/Guayaquil'`;
/** Código que indica que la tabla o la columna no existe (o el tipo no tiene ese valor). */
const SIN_TABLA = new Set(['42P01', '42703', '42883', '22P02']);

const NOMBRE: Record<TipoAmbiental, string> = {
  TEMPERATURA: 'Temperatura',
  HUMEDAD: 'Humedad del suelo',
};

const numero = (v: unknown) =>
  v === null || v === undefined ? null : Number(v);
const texto = (n: number, unidad: string | null) =>
  `${n.toLocaleString('es-EC', { maximumFractionDigits: 1 })}${unidad === '%' ? ' %' : unidad ? ` ${unidad}` : ''}`;

export function estadoLectura(
  valor: number | null,
  min: number | null,
  max: number | null,
): EstadoLectura {
  if (valor === null) return 'SIN_DATOS';
  if (min === null && max === null) return 'SIN_RANGO';
  if (min !== null && valor < min) return 'BAJO';
  if (max !== null && valor > max) return 'ALTO';
  return 'NORMAL';
}

function hace(horas: number) {
  if (horas < 1) return 'hace menos de 1 h';
  if (horas < 48) return `hace ${Math.round(horas)} h`;
  return `hace ${Math.round(horas / 24)} d`;
}

@Injectable()
export class CondicionesService {
  private readonly log = new Logger(CondicionesService.name);

  constructor(private readonly db: DataSource) {}

  private async existe() {
    const [{ existe }] = await this.db.query(
      `SELECT to_regclass('public.dispositivos') IS NOT NULL
              AND to_regclass('public.sensores') IS NOT NULL
              AND to_regclass('public.lecturas') IS NOT NULL AS existe`,
    );
    return existe as boolean;
  }

  /** Ejecuta la consulta; si las tablas de Monitoreo no tienen la forma esperada devuelve null. */
  private async leer<T>(consulta: () => Promise<T>): Promise<T | null> {
    try {
      return await consulta();
    } catch (e) {
      const codigo =
        (e as { driverError?: { code?: string }; code?: string }).driverError
          ?.code ?? (e as { code?: string }).code;
      if (!codigo || !SIN_TABLA.has(codigo)) throw e;
      this.log.warn(
        `Las tablas de Monitoreo ambiental no tienen la forma esperada: ${(e as Error).message}`,
      );
      return null;
    }
  }

  /**
   * Sensores de temperatura y humedad de dispositivos activos con su última
   * lectura. `soloLotesActivos` para las alertas; el detalle de un lote los
   * muestra aunque el lote esté retirado.
   */
  private async sensores(filtro: {
    loteId?: number;
    soloLotesActivos?: boolean;
    /** Todas las variables (pantalla de sensores); por omisión solo temperatura y humedad. */
    todasLasVariables?: boolean;
  }): Promise<SensorLote[] | null> {
    return this.leer(async () => {
      const filas: Record<string, unknown>[] = await this.db.query(
        `SELECT s.id, s.tipo::text AS tipo, s.unidad, s.umbral_min::float8 AS umbral_min, s.umbral_max::float8 AS umbral_max,
                d.id AS dispositivo_id, d.nombre AS dispositivo, l.id AS lote_id, l.nombre_lote AS lote,
                ul.valor::float8 AS valor,
                to_char(ul.fecha_registro AT TIME ZONE ${ZONA}, 'YYYY-MM-DD"T"HH24:MI:SS') || '-05:00' AS fecha,
                (extract(epoch FROM now() - ul.fecha_registro) / 3600)::float8 AS horas
           FROM sensores s
           JOIN dispositivos d ON d.id = s.dispositivo_id
           JOIN lotes l ON l.id = d.lote_id
           LEFT JOIN LATERAL (
                SELECT le.valor, le.fecha_registro FROM lecturas le
                 WHERE le.sensor_id = s.id ORDER BY le.fecha_registro DESC, le.id DESC LIMIT 1
           ) ul ON true
          WHERE coalesce(d.activo, true) AND ($1::text[] IS NULL OR s.tipo::text = ANY($1::text[]))
            AND ($2::int IS NULL OR l.id = $2)
            AND (NOT $3::boolean OR l.estado = 'ACTIVO')
          ORDER BY l.nombre_lote, d.nombre, s.tipo::text DESC, s.id`,
        [
          filtro.todasLasVariables ? null : [...TIPOS_AMBIENTALES],
          filtro.loteId ?? null,
          !!filtro.soloLotesActivos,
        ],
      );
      return filas.map((f) => {
        const valor = numero(f.valor);
        const horas = numero(f.horas);
        const umbralMin = numero(f.umbral_min);
        const umbralMax = numero(f.umbral_max);
        return {
          id: f.id as number,
          tipo: f.tipo as string,
          unidad: (f.unidad as string | null) ?? null,
          umbral_min: umbralMin,
          umbral_max: umbralMax,
          dispositivo_id: f.dispositivo_id as number,
          dispositivo: f.dispositivo as string,
          lote_id: f.lote_id as number,
          lote: f.lote as string,
          valor,
          fecha: (f.fecha as string | null) ?? null,
          horas,
          reciente: horas !== null && horas <= DIAS_RECIENTE * 24,
          estado: estadoLectura(valor, umbralMin, umbralMax),
        };
      });
    });
  }

  /**
   * Condiciones de un lote: cada sensor con su última lectura y, por día, el
   * promedio, el mínimo y el máximo de los últimos `dias` días (hora de Ecuador).
   */
  async lote(loteId: number, dias = 7) {
    const [lote] = await this.db.query(`SELECT id FROM lotes WHERE id = $1`, [
      loteId,
    ]);
    if (!lote) throw new NotFoundException('Lote no encontrado');
    const vacio = {
      disponible: false,
      dias,
      dias_reciente: DIAS_RECIENTE,
      sensores: [],
    };
    if (!(await this.existe())) return vacio;

    const sensores = await this.sensores({ loteId });
    if (!sensores) return vacio;
    const porSensor = await this.series(sensores.map((s) => s.id), dias);
    if (!porSensor) return vacio;
    return {
      disponible: true,
      dias,
      dias_reciente: DIAS_RECIENTE,
      sensores: sensores.map((s) => ({
        ...s,
        serie: porSensor.get(s.id) ?? [],
      })),
    };
  }

  /** Promedio, mínimo y máximo por día (hora de Ecuador) de cada sensor en los últimos `dias` días. */
  private async series(ids: number[], dias: number) {
    const filas = await this.leer(async () => {
      const r: Record<string, unknown>[] = await this.db.query(
        `SELECT le.sensor_id, (le.fecha_registro AT TIME ZONE ${ZONA})::date::text AS dia,
                avg(le.valor)::float8 AS promedio, min(le.valor)::float8 AS minimo,
                max(le.valor)::float8 AS maximo, count(*)::int AS lecturas
           FROM lecturas le
          WHERE le.sensor_id = ANY($1::int[])
            AND le.fecha_registro >= (((now() AT TIME ZONE ${ZONA})::date - ($2::int - 1)) AT TIME ZONE ${ZONA})
          GROUP BY 1, 2 ORDER BY 1, 2`,
        [ids, dias],
      );
      return r;
    });
    if (!filas) return null;
    const porSensor = new Map<number, DiaSerie[]>();
    for (const f of filas) {
      const lista = porSensor.get(f.sensor_id as number) ?? [];
      lista.push({
        dia: f.dia as string,
        promedio: Math.round(Number(f.promedio) * 10) / 10,
        minimo: Number(f.minimo),
        maximo: Number(f.maximo),
        lecturas: Number(f.lecturas),
      });
      porSensor.set(f.sensor_id as number, lista);
    }
    return porSensor;
  }

  /**
   * Pantalla de sensores: todos los sensores de los dispositivos activos (o de
   * un lote) con su última lectura, su serie diaria y las últimas lecturas del
   * periodo. Solo lectura: los rangos y los dispositivos son de Monitoreo.
   */
  async general(loteId: number | undefined, dias: number) {
    const vacio = {
      disponible: false,
      dias,
      dias_reciente: DIAS_RECIENTE,
      dispositivos_inactivos: 0,
      sensores: [] as (SensorLote & { serie: DiaSerie[] })[],
      lecturas: [] as Record<string, unknown>[],
    };
    if (loteId) {
      const [lote] = await this.db.query(`SELECT id FROM lotes WHERE id = $1`, [loteId]);
      if (!lote) throw new NotFoundException('Lote no encontrado');
    }
    if (!(await this.existe())) return vacio;
    const sensores = await this.sensores({ loteId, todasLasVariables: true });
    if (!sensores) return vacio;
    const ids = sensores.map((s) => s.id);
    const [porSensor, lecturas, inactivos] = await Promise.all([
      this.series(ids, dias),
      this.leer(async () => {
        const r: Record<string, unknown>[] = await this.db.query(
          `SELECT le.id, le.sensor_id, s.tipo::text AS tipo, s.unidad, le.valor::float8 AS valor,
                  to_char(le.fecha_registro AT TIME ZONE ${ZONA}, 'YYYY-MM-DD"T"HH24:MI:SS') || '-05:00' AS fecha,
                  s.umbral_min::float8 AS umbral_min, s.umbral_max::float8 AS umbral_max,
                  d.nombre AS dispositivo, l.nombre_lote AS lote
             FROM lecturas le
             JOIN sensores s ON s.id = le.sensor_id
             JOIN dispositivos d ON d.id = s.dispositivo_id
             JOIN lotes l ON l.id = d.lote_id
            WHERE le.sensor_id = ANY($1::int[])
              AND le.fecha_registro >= (((now() AT TIME ZONE ${ZONA})::date - ($2::int - 1)) AT TIME ZONE ${ZONA})
            ORDER BY le.fecha_registro DESC, le.id DESC
            LIMIT 200`,
          [ids, dias],
        );
        return r;
      }),
      this.leer(async () => {
        const [r] = await this.db.query(
          `SELECT count(*)::int AS n FROM dispositivos d WHERE NOT coalesce(d.activo, true)
              AND ($1::int IS NULL OR d.lote_id = $1)`,
          [loteId ?? null],
        );
        return Number(r.n);
      }),
    ]);
    if (!porSensor || !lecturas) return vacio;
    return {
      disponible: true,
      dias,
      dias_reciente: DIAS_RECIENTE,
      dispositivos_inactivos: inactivos ?? 0,
      sensores: sensores.map((s) => ({ ...s, serie: porSensor.get(s.id) ?? [] })),
      lecturas: lecturas.map((l) => {
        const valor = Number(l.valor);
        return {
          ...l,
          estado: estadoLectura(valor, numero(l.umbral_min), numero(l.umbral_max)),
        };
      }),
    };
  }

  /**
   * Alertas del panel: sensores de lotes activos cuya última lectura es
   * reciente y está fuera de su rango. La humedad del suelo baja es prioridad
   * alta y sugiere planificar un riego.
   */
  async alertas(): Promise<AlertaAmbiental[]> {
    if (!(await this.existe())) return [];
    const sensores = await this.sensores({ soloLotesActivos: true });
    if (!sensores) return [];
    const fuera = sensores.filter(
      (
        s,
      ): s is SensorLote & {
        valor: number;
        horas: number;
        estado: 'BAJO' | 'ALTO';
      } => s.reciente && (s.estado === 'BAJO' || s.estado === 'ALTO'),
    );
    if (fuera.length === 0) return [];

    const [riego] = await this.db.query(
      `SELECT id FROM tipos_tarea WHERE lower(nombre_tarea) = 'riego' AND estado = 'ACTIVO' ORDER BY id LIMIT 1`,
    );
    return fuera.map((s) => {
      const bajo = s.estado === 'BAJO';
      const limite = bajo ? s.umbral_min : s.umbral_max;
      const riegoSugerido = s.tipo === 'HUMEDAD' && bajo;
      return {
        tipo: 'SENSOR_FUERA_RANGO' as const,
        nivel: riegoSugerido ? ('ALTA' as const) : ('MEDIA' as const),
        titulo: `${NOMBRE[s.tipo as TipoAmbiental]} ${bajo ? 'baja' : 'alta'} en ${s.lote}`,
        detalle:
          `${texto(s.valor, s.unidad)} (${bajo ? 'mínimo' : 'máximo'} ${texto(limite as number, s.unidad)})` +
          ` · ${s.dispositivo} · ${hace(s.horas)}`,
        referencia_id: s.id,
        lote_id: s.lote_id,
        fecha: s.fecha ? s.fecha.slice(0, 10) : null,
        variable: s.tipo as TipoAmbiental,
        estado: s.estado,
        tipo_tarea_id: riegoSugerido
          ? ((riego?.id as number | undefined) ?? null)
          : null,
      };
    });
  }

  /**
   * Hoja de vida del lote: por semana y variable, el promedio, el mínimo, el
   * máximo y cuántas lecturas salieron del rango, entre `desde` y `hasta`.
   * Usa los dispositivos que hoy están en el lote.
   */
  async semanas(loteId: number, desde: string, hasta: string) {
    if (!(await this.existe()))
      return { disponible: false, semanas: [] as SemanaCondiciones[] };
    const filas = await this.leer(async () => {
      const r: Record<string, unknown>[] = await this.db.query(
        `SELECT date_trunc('week', le.fecha_registro AT TIME ZONE ${ZONA})::date::text AS semana,
                s.tipo::text AS tipo, min(s.unidad) AS unidad,
                avg(le.valor)::float8 AS promedio, min(le.valor)::float8 AS minimo, max(le.valor)::float8 AS maximo,
                count(*)::int AS lecturas,
                count(*) FILTER (WHERE le.valor < s.umbral_min OR le.valor > s.umbral_max)::int AS fuera_rango
           FROM lecturas le
           JOIN sensores s ON s.id = le.sensor_id
           JOIN dispositivos d ON d.id = s.dispositivo_id
          WHERE d.lote_id = $1 AND s.tipo::text = ANY($2::text[])
            AND (le.fecha_registro AT TIME ZONE ${ZONA})::date BETWEEN $3::date AND $4::date
          GROUP BY 1, 2 ORDER BY 1, 2 DESC`,
        [loteId, [...TIPOS_AMBIENTALES], desde, hasta],
      );
      return r;
    });
    if (!filas)
      return { disponible: false, semanas: [] as SemanaCondiciones[] };
    return {
      disponible: true,
      semanas: filas.map((f): SemanaCondiciones => ({
        semana: f.semana as string,
        tipo: f.tipo as TipoAmbiental,
        unidad: (f.unidad as string | null) ?? null,
        promedio: Math.round(Number(f.promedio) * 10) / 10,
        minimo: Number(f.minimo),
        maximo: Number(f.maximo),
        lecturas: Number(f.lecturas),
        fuera_rango: Number(f.fuera_rango),
      })),
    };
  }
}
