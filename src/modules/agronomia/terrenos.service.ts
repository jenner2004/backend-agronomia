import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import type { UsuarioSesion } from '../auth/guards/sesion.guard';
import { CrearTerrenoDto, RepartirTerrenoDto } from './dto/agronomia.dto';
import { auditar, hoy } from './comun';
import { LotesService, bloquearTerreno } from './lotes.service';

const COLUMNAS_TERRENO = `
  t.id, t.codigo, t.nombre, t.ubicacion, t.columnas, t.filas,
  t.distancia_plantas_m::float8 AS distancia_plantas_m, t.distancia_filas_m::float8 AS distancia_filas_m,
  (t.columnas * t.distancia_plantas_m)::float8 AS largo_m, (t.filas * t.distancia_filas_m)::float8 AS ancho_m,
  round(t.columnas * t.distancia_plantas_m * t.filas * t.distancia_filas_m / 10000, 2)::float8 AS area_ha,
  t.estado, t.fecha_retiro::text AS fecha_retiro, t.motivo_retiro, t.observacion,
  (SELECT count(*)::int FROM lotes l WHERE l.terreno_id = t.id AND l.estado = 'ACTIVO') AS lotes_activos,
  coalesce((SELECT sum((l.fila_fin - l.fila_inicio + 1) * (l.col_fin - l.col_inicio + 1))::int
              FROM lotes l WHERE l.terreno_id = t.id AND l.estado = 'ACTIVO'), 0) AS celdas_ocupadas,
  (SELECT count(*)::int FROM plantas p JOIN lotes l ON l.id = p.lote_id
    WHERE l.terreno_id = t.id AND l.estado = 'ACTIVO' AND p.estado_planta <> 'INACTIVA') AS plantas_activas,
  (SELECT count(*)::int FROM plantas p JOIN lotes l ON l.id = p.lote_id
    WHERE l.terreno_id = t.id AND l.estado = 'ACTIVO' AND p.estado_planta = 'ENFERMA') AS plantas_enfermas,
  (SELECT count(*)::int FROM tareas ta JOIN lotes l ON l.id = ta.lote_id
    WHERE l.terreno_id = t.id AND ta.estado IN ('PENDIENTE', 'EN_PROCESO') AND ta.fecha_fin < current_date) AS tareas_vencidas`;

/** Cortes casi iguales de `total` en `partes` tramos, como [inicio, fin] desde 1. */
const cortes = (total: number, partes: number) =>
  Array.from({ length: partes }, (_, i) => [
    Math.floor((i * total) / partes) + 1,
    Math.floor(((i + 1) * total) / partes),
  ]);

/**
 * Reparte una cuadrícula de columnas × filas en `n` bloques rectangulares: elige
 * cuántos bloques a lo ancho y a lo alto para que cada lote sea lo más cuadrado
 * posible en metros. Ej.: 12 × 8 a 5×5 m en 4 → cuatro lotes de 6 × 4.
 */
export function repartirCuadricula(columnas: number, filas: number, n: number, dPlantas: number, dFilas: number) {
  let mejor: { a: number; b: number; d: number } | null = null;
  for (let a = 1; a <= n; a++) {
    if (n % a) continue;
    const b = n / a; // a bloques a lo ancho, b a lo alto
    if (a > columnas || b > filas) continue;
    const d = Math.abs(Math.log(((columnas / a) * dPlantas) / ((filas / b) * dFilas)));
    if (!mejor || d < mejor.d) mejor = { a, b, d };
  }
  if (!mejor) throw new BadRequestException(`El terreno no se puede repartir en ${n} lotes`);
  const enColumnas = cortes(columnas, mejor.a), enFilas = cortes(filas, mejor.b);
  return enFilas.flatMap(([fi, ff]) => enColumnas.map(([ci, cf]) => ({ fila_inicio: fi, fila_fin: ff, col_inicio: ci, col_fin: cf })));
}

/**
 * Terrenos: cuadrícula de árboles con su marco de plantación, que se reparte en
 * lotes. Un terreno que ya perdió su vida útil se retira (sus lotes también); solo
 * se elimina de verdad si nunca tuvo actividad.
 */
@Injectable()
export class TerrenosService {
  constructor(
    private readonly db: DataSource,
    private readonly lotes: LotesService,
  ) {}

  listar(incluirRetirados: boolean) {
    return this.db.query(
      `SELECT ${COLUMNAS_TERRENO} FROM terrenos t
        WHERE $1 OR t.estado = 'ACTIVO' ORDER BY t.estado, t.nombre`,
      [incluirRetirados],
    );
  }

  /** El terreno con sus lotes activos y las plantas de cada celda (para el mapa). */
  async obtener(id: number) {
    const [terreno] = await this.db.query(`SELECT ${COLUMNAS_TERRENO} FROM terrenos t WHERE t.id = $1`, [id]);
    if (!terreno) throw new NotFoundException('Terreno no encontrado');
    const [lotes, plantas] = await Promise.all([
      this.lotes.listar(id).then((l: { estado: string }[]) => l.filter((x) => x.estado === 'ACTIVO')),
      this.db.query(
        `SELECT p.id, p.lote_id, p.codigo_planta, p.estado_planta, p.fila, p.columna
           FROM plantas p JOIN lotes l ON l.id = p.lote_id
          WHERE l.terreno_id = $1 AND l.estado = 'ACTIVO' AND p.fila IS NOT NULL
          ORDER BY p.fila, p.columna`,
        [id],
      ),
    ]);
    return { terreno, lotes, plantas };
  }

  /** El siguiente código libre «T» + número de 3 cifras (cuenta también los retirados). */
  async siguienteCodigo(m: EntityManager = this.db.manager) {
    const [{ codigo }] = await m.query(
      `SELECT 'T' || lpad((coalesce(max(substring(codigo FROM '^[Tt]([0-9]{1,6})$')::int), 0) + 1)::text, 3, '0') AS codigo
         FROM terrenos`,
    );
    return { codigo: codigo as string };
  }

  async crear(actor: UsuarioSesion, dto: CrearTerrenoDto) {
    const id = await this.db.transaction(async (m) => {
      if (!dto.codigo) {
        // Dos altas a la vez no deben sacar el mismo número.
        await m.query(`SELECT pg_advisory_xact_lock(hashtext('terrenos.codigo'))`);
        dto.codigo = (await this.siguienteCodigo(m)).codigo;
      }
      const [{ id }] = await m.query(
        `INSERT INTO terrenos (codigo, nombre, ubicacion, columnas, filas, distancia_plantas_m, distancia_filas_m, observacion)
         VALUES ($1, $2, $3, $4, $5, coalesce($6, 5), coalesce($7, 5), $8) RETURNING id`,
        [dto.codigo, dto.nombre, dto.ubicacion ?? null, dto.columnas, dto.filas,
         dto.distancia_plantas_m ?? null, dto.distancia_filas_m ?? null, dto.observacion ?? null],
      );
      await auditar(m, actor, {
        tabla: 'terrenos', accion: 'INSERT', registroId: id,
        descripcion: `Alta del terreno ${dto.codigo} «${dto.nombre}»: ${dto.columnas} × ${dto.filas} árboles`
          + ` a ${dto.distancia_plantas_m ?? 5} × ${dto.distancia_filas_m ?? 5} m`,
      });
      return id as number;
    });
    return this.obtener(id);
  }

  async actualizar(actor: UsuarioSesion, id: number, dto: CrearTerrenoDto) {
    await this.db.transaction(async (m) => {
      const t = await bloquearTerreno(m, id);
      if (t.estado !== 'ACTIVO') throw new BadRequestException('El terreno está retirado');
      dto.codigo = dto.codigo || t.codigo;
      if (dto.codigo !== t.codigo) {
        // Los códigos de sus lotes y plantas (T001-L1-F02C03) se hicieron con el código actual.
        const [{ n }] = await m.query(`SELECT count(*)::int AS n FROM lotes WHERE terreno_id = $1`, [id]);
        if (n)
          throw new BadRequestException(
            `No se puede cambiar el código: sus lotes y plantas ya lo llevan (${t.codigo}-L1…)`,
          );
      }
      const [fuera] = await m.query(
        `SELECT count(*)::int AS n FROM lotes WHERE terreno_id = $1 AND estado = 'ACTIVO'
            AND (fila_fin > $2 OR col_fin > $3)`,
        [id, dto.filas, dto.columnas],
      );
      if (fuera.n) throw new BadRequestException('Hay lotes que quedarían fuera del terreno con ese tamaño');
      // El marco cambia el área de los lotes: se recalcula.
      await m.query(
        `UPDATE terrenos SET codigo = $2, nombre = $3, ubicacion = $4, columnas = $5, filas = $6,
                distancia_plantas_m = coalesce($7, distancia_plantas_m), distancia_filas_m = coalesce($8, distancia_filas_m),
                observacion = $9
          WHERE id = $1`,
        [id, dto.codigo, dto.nombre, dto.ubicacion ?? null, dto.columnas, dto.filas,
         dto.distancia_plantas_m ?? null, dto.distancia_filas_m ?? null, dto.observacion ?? null],
      );
      await m.query(
        `UPDATE lotes l SET area_hectareas = round((l.fila_fin - l.fila_inicio + 1) * (l.col_fin - l.col_inicio + 1)
                                              * t.distancia_plantas_m * t.distancia_filas_m / 10000, 2)
           FROM terrenos t WHERE t.id = l.terreno_id AND l.terreno_id = $1 AND l.fila_inicio IS NOT NULL`,
        [id],
      );
      const cambios = [
        dto.columnas !== t.columnas || dto.filas !== t.filas ? `tamaño ${t.columnas} × ${t.filas} → ${dto.columnas} × ${dto.filas}` : '',
        (dto.distancia_plantas_m ?? t.distancia_plantas_m) !== t.distancia_plantas_m
          || (dto.distancia_filas_m ?? t.distancia_filas_m) !== t.distancia_filas_m ? 'nuevo marco de plantación' : '',
      ].filter(Boolean);
      await auditar(m, actor, {
        tabla: 'terrenos', accion: 'UPDATE', registroId: id,
        descripcion: `Cambio del terreno ${dto.codigo} «${dto.nombre}»${cambios.length ? ` (${cambios.join('; ')})` : ''}`,
      });
    });
    return this.obtener(id);
  }

  /** Reparte un terreno sin lotes activos en N lotes rectangulares (con sus plantas si está plantado). */
  async repartir(actor: UsuarioSesion, id: number, dto: RepartirTerrenoDto) {
    this.lotes.fechaSiembra(dto); // valida la siembra antes de tocar nada
    await this.db.transaction(async (m) => {
      const t = await bloquearTerreno(m, id);
      if (t.estado !== 'ACTIVO') throw new BadRequestException('El terreno está retirado');
      const [{ activos, total }] = await m.query(
        `SELECT count(*) FILTER (WHERE estado = 'ACTIVO')::int AS activos, count(*)::int AS total
           FROM lotes WHERE terreno_id = $1`,
        [id],
      );
      if (activos) throw new BadRequestException('El terreno ya tiene lotes: retírelos antes de repartirlo de nuevo');
      const bloques = repartirCuadricula(t.columnas, t.filas, dto.lotes, t.distancia_plantas_m, t.distancia_filas_m);
      for (const [i, b] of bloques.entries()) {
        const n = total + i + 1; // los códigos de lotes retirados no se reutilizan
        await this.lotes.insertar(m, actor, {
          codigo_lote: `${t.codigo}-L${n}`, nombre_lote: `Lote ${n}`, etapa: dto.etapa,
          fecha_siembra: dto.fecha_siembra, edad_anios: dto.edad_anios, edad_meses: dto.edad_meses,
          variedad: dto.variedad, terreno_id: id, ...b,
        }, t);
      }
      await auditar(m, actor, {
        tabla: 'terrenos', accion: 'UPDATE', registroId: id,
        descripcion: `Terreno ${t.codigo} repartido en ${bloques.length} lotes`,
      });
    });
    return this.obtener(id);
  }

  /** Retira el terreno y sus lotes (se cancela lo pendiente; el historial se conserva). */
  async retirar(actor: UsuarioSesion, id: number, motivo: string) {
    await this.db.transaction(async (m) => {
      const t = await bloquearTerreno(m, id);
      if (t.estado !== 'ACTIVO') throw new BadRequestException('El terreno ya está retirado');
      const lotes: { id: number }[] = await m.query(
        `SELECT id FROM lotes WHERE terreno_id = $1 AND estado = 'ACTIVO'`,
        [id],
      );
      await this.lotes.retirar(m, actor, lotes.map((l) => l.id), `terreno ${t.codigo} retirado`);
      await m.query(
        `UPDATE terrenos SET estado = 'RETIRADO', fecha_retiro = $2, motivo_retiro = $3 WHERE id = $1`,
        [id, hoy(), motivo],
      );
      await auditar(m, actor, {
        tabla: 'terrenos', accion: 'UPDATE', registroId: id,
        descripcion: `Terreno ${t.codigo} retirado: ${motivo}`,
      });
    });
    return this.obtener(id);
  }

  /** Borra un terreno que nunca tuvo actividad (sin tareas, actividades ni dispositivos en sus lotes). */
  async eliminar(actor: UsuarioSesion, id: number) {
    await this.db.transaction(async (m) => {
      const t = await bloquearTerreno(m, id);
      const [uso] = await m.query(
        `SELECT (SELECT count(*) FROM tareas x JOIN lotes l ON l.id = x.lote_id WHERE l.terreno_id = $1)
              + (SELECT count(*) FROM planificaciones x JOIN lotes l ON l.id = x.lote_id WHERE l.terreno_id = $1)
              + (SELECT count(*) FROM dispositivos x JOIN lotes l ON l.id = x.lote_id WHERE l.terreno_id = $1) AS n`,
        [id],
      );
      if (Number(uso.n)) {
        throw new BadRequestException('El terreno tiene historial: retírelo en lugar de eliminarlo');
      }
      await m.query(`DELETE FROM plantas WHERE lote_id IN (SELECT id FROM lotes WHERE terreno_id = $1)`, [id]);
      await m.query(`DELETE FROM lotes WHERE terreno_id = $1`, [id]);
      await m.query(`DELETE FROM terrenos WHERE id = $1`, [id]);
      await auditar(m, actor, {
        tabla: 'terrenos', accion: 'DELETE', registroId: id,
        descripcion: `Terreno ${t.codigo} eliminado (no tenía actividad)`,
      });
    });
    return { eliminado: true };
  }
}
