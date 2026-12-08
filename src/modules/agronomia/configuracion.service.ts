import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import type { UsuarioSesion } from '../auth/guards/sesion.guard';
import { TipoTareaDto } from './dto/agronomia.dto';
import { auditar, camposDelTipo, escaparLike } from './comun';

interface TipoActual {
  id: number;
  nombre_tarea: string;
  app_registro: string;
  campos: number;
  tareas: number;
}

/**
 * Configuración del módulo que antes solo se cambiaba por SQL: el catálogo de
 * tipos de actividad (con sus fotos mínimas) y la búsqueda general.
 *
 * Los campos que devuelve cada app (tipos_tarea_campos) son el contrato con
 * Producción y Sanidad: aquí solo se muestran, no se editan.
 */
@Injectable()
export class ConfiguracionService {
  constructor(private readonly db: DataSource) {}

  // ------------------------------------------------------ tipos de actividad

  /** Todos los tipos (activos e inactivos) con cuánto se usan. */
  tipos() {
    return this.db.query(
      `SELECT t.id, t.nombre_tarea AS nombre, t.descripcion, t.color, t.consume_insumos, t.app_registro,
              coalesce((to_jsonb(t) ->> 'fotos_minimas')::int, 0) AS fotos_minimas, t.estado, ${camposDelTipo('t.id')} AS campos,
              (SELECT count(*)::int FROM planificaciones p WHERE p.tipo_tarea_id = t.id) AS actividades,
              (SELECT count(*)::int FROM tareas ta WHERE ta.tipo_tarea_id = t.id) AS tareas,
              (SELECT count(*)::int FROM recomendaciones r WHERE r.tipo_tarea_id = t.id) AS recomendaciones
         FROM tipos_tarea t
        ORDER BY t.estado, t.nombre_tarea`,
    );
  }

  async crearTipo(actor: UsuarioSesion, dto: TipoTareaDto) {
    return this.db.transaction(async (m) => {
      await this.nombreLibre(m, dto.nombre);
      const [{ id }] = await m.query(
        `INSERT INTO tipos_tarea (nombre_tarea, descripcion, color, consume_insumos, app_registro, fotos_minimas, estado)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [dto.nombre, dto.descripcion ?? null, dto.color ?? null, dto.consume_insumos, dto.app_registro,
         dto.fotos_minimas, dto.estado],
      );
      await auditar(m, actor, {
        tabla: 'tipos_tarea',
        accion: 'INSERT',
        registroId: id,
        descripcion: `Tipo de actividad «${dto.nombre}» creado`,
      });
      return { id };
    });
  }

  async actualizarTipo(actor: UsuarioSesion, id: number, dto: TipoTareaDto) {
    return this.db.transaction(async (m) => {
      const [actual]: TipoActual[] = await m.query(
        `SELECT t.id, t.nombre_tarea, t.app_registro::text AS app_registro,
                (SELECT count(*)::int FROM tipos_tarea_campos c WHERE c.tipo_tarea_id = t.id) AS campos,
                (SELECT count(*)::int FROM tareas ta WHERE ta.tipo_tarea_id = t.id) AS tareas
           FROM tipos_tarea t WHERE t.id = $1 FOR UPDATE`,
        [id],
      );
      if (!actual) throw new NotFoundException('Tipo de actividad no encontrado');
      if (dto.nombre !== actual.nombre_tarea) {
        // Los scripts y las apps de Producción y Sanidad ubican estos tipos por su nombre.
        if (actual.campos > 0 || actual.app_registro === 'SANIDAD') {
          throw new BadRequestException(
            'Este tipo tiene campos acordados con Producción o lo usa la app de Sanidad: no se le puede cambiar el nombre',
          );
        }
        await this.nombreLibre(m, dto.nombre, id);
      }
      if (dto.app_registro !== actual.app_registro && actual.tareas > 0) {
        throw new BadRequestException(
          'Ya hay tareas de este tipo: no se puede cambiar la app que las registra',
        );
      }
      await m.query(
        `UPDATE tipos_tarea SET nombre_tarea = $2, descripcion = $3, color = $4, consume_insumos = $5,
                app_registro = $6, fotos_minimas = $7, estado = $8
          WHERE id = $1`,
        [id, dto.nombre, dto.descripcion ?? null, dto.color ?? null, dto.consume_insumos, dto.app_registro,
         dto.fotos_minimas, dto.estado],
      );
      await auditar(m, actor, {
        tabla: 'tipos_tarea',
        accion: 'UPDATE',
        registroId: id,
        descripcion: `Tipo de actividad «${dto.nombre}» actualizado (fotos mínimas ${dto.fotos_minimas}, ${dto.estado})`,
      });
      return { id };
    });
  }

  private async nombreLibre(m: { query: DataSource['query'] }, nombre: string, excepto?: number) {
    const [otro] = await m.query(
      `SELECT id FROM tipos_tarea WHERE lower(nombre_tarea) = lower($1) AND id <> coalesce($2::int, 0)`,
      [nombre, excepto ?? null],
    );
    if (otro) throw new ConflictException('Ya existe un tipo de actividad con ese nombre');
  }

  // --------------------------------------------------------------- búsqueda

  /**
   * Búsqueda general de información agronómica (HU02): terrenos, lotes,
   * plantas, actividades, insumos, cursos y estudiantes. Hasta 8 de cada uno.
   * Cada sección solo se devuelve si el usuario tiene el permiso de verla.
   */
  async buscar(actor: UsuarioSesion, q: string) {
    const permisos = new Set(actor.permisos);
    const puede = (...p: string[]) => p.some((x) => permisos.has(x));
    const texto = `%${escaparLike(q)}%`;
    const vacio = Promise.resolve([]);
    const verLotes = puede('AGRO_LOTES', 'AGRO_CONSULTAR');
    const [terrenos, lotes, plantas, actividades, insumos, cursos, estudiantes] = await Promise.all([
      verLotes
        ? this.db.query(
            `SELECT id, codigo, nombre, estado FROM terrenos
              WHERE concat_ws(' ', codigo, nombre, ubicacion) ILIKE $1
              ORDER BY estado, nombre LIMIT 8`,
            [texto],
          )
        : vacio,
      verLotes
        ? this.db.query(
            `SELECT id, codigo_lote, nombre_lote, etapa, estado FROM lotes
              WHERE concat_ws(' ', codigo_lote, nombre_lote, ubicacion, variedad) ILIKE $1
              ORDER BY estado, nombre_lote LIMIT 8`,
            [texto],
          )
        : vacio,
      verLotes
        ? this.db.query(
            `SELECT pl.id, pl.codigo_planta, pl.estado_planta, pl.lote_id, l.nombre_lote AS lote
               FROM plantas pl JOIN lotes l ON l.id = pl.lote_id
              WHERE pl.codigo_planta ILIKE $1
              ORDER BY pl.codigo_planta LIMIT 8`,
            [texto],
          )
        : vacio,
      puede('AGRO_ACTIVIDADES')
        ? this.db.query(
            `SELECT p.id, p.titulo, p.fecha::text AS fecha, p.estado, tt.nombre_tarea AS tipo, tt.color,
                    l.nombre_lote AS lote
               FROM planificaciones p
               JOIN tipos_tarea tt ON tt.id = p.tipo_tarea_id
               JOIN lotes l ON l.id = p.lote_id
              WHERE concat_ws(' ', p.titulo, p.observacion, tt.nombre_tarea) ILIKE $1
              ORDER BY abs(p.fecha - current_date), p.id DESC LIMIT 8`,
            [texto],
          )
        : vacio,
      puede('AGRO_INSUMOS', 'AGRO_CONSULTAR')
        ? this.db.query(
            `SELECT id, nombre, categoria, unidad, stock_actual::float8 AS stock_actual, estado FROM insumos
              WHERE concat_ws(' ', nombre, categoria) ILIKE $1
              ORDER BY estado, nombre LIMIT 8`,
            [texto],
          )
        : vacio,
      puede('AGRO_CURSOS')
        ? this.db.query(
            `SELECT id, nombre, periodo, paralelo FROM cursos
              WHERE activo AND concat_ws(' ', nombre, periodo, paralelo) ILIKE $1
              ORDER BY periodo DESC, nombre LIMIT 8`,
            [texto],
          )
        : vacio,
      puede('AGRO_ACTIVIDADES', 'AGRO_CURSOS')
        ? this.db.query(
            `SELECT u.id, trim(u.nombres || ' ' || u.apellidos) AS nombre, u.correo
               FROM usuarios u JOIN roles r ON r.id = u.rol_id
              WHERE u.activo AND r.nombre_rol = 'ESTUDIANTE'
                AND concat_ws(' ', u.nombres, u.apellidos, u.cedula, u.correo) ILIKE $1
              ORDER BY u.apellidos, u.nombres LIMIT 8`,
            [texto],
          )
        : vacio,
    ]);
    return { terrenos, lotes, plantas, actividades, insumos, cursos, estudiantes };
  }
}
