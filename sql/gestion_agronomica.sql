-- =============================================================================
-- Gestión agronómica (García Palma Jandry Jenner): cambios a guanabana3, versión 14
-- Solo toca tablas del módulo (lotes, plantas, tipos_tarea, tareas) y las del
-- control de acceso que administra este proyecto (permisos, rol_permisos; y solo
-- índices en carrera_permisos, usuario_permisos y usuarios).
-- No modifica tablas de otros módulos (token_session, sensores…). Excepción: la
-- versión 11 agrega a «registros» las columnas y reglas que pidió Producción
-- (Jordan, documento del 26/10) y la 12 el motivo de anulación (mensaje del 04/11);
-- el contenido de los registros sigue siendo suyo. La 13 agrega las fotos de evidencia
-- (tabla evidencias_foto, del ERP), que solo referencian registros y fito_afectaciones;
-- la 14 cambia el máximo de fotos cuando la actividad marca plantas (acuerdo con Jordan, 30/11).
-- Solo AGREGA columnas, tablas, vistas, restricciones, datos y triggers (tareas, lotes).
-- No borra nada del grupo.
-- Las fechas de alta y cambio se registran en la tabla auditoria, no en columnas
-- creado_at (la versión 3 quita las que agregaba la versión 2).
-- Todo va en una transacción: si algo falla, no se aplica nada.
-- Se puede ejecutar varias veces (es idempotente).
--
-- Modelo del calendario:
--   planificaciones = el "evento" del calendario (qué, dónde, cuándo, insumos totales).
--   tareas          = la asignación de ese evento a UN estudiante (lo que ve Jordan
--                     en "Mis tareas"). Una planificación sin tareas = "sin asignar".
-- =============================================================================
BEGIN;

-- -----------------------------------------------------------------------------
-- 0. Tipos enumerados nuevos
-- -----------------------------------------------------------------------------
DO $$ BEGIN
  CREATE TYPE public.lotes_etapa_enum AS ENUM ('PREPARACION_TERRENO', 'PLANTADO');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TYPE public.planificaciones_estado_enum AS ENUM ('ACTIVA', 'CANCELADA');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TYPE public.prioridad_enum AS ENUM ('ALTA', 'MEDIA', 'BAJA');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TYPE public.insumos_categoria_enum AS ENUM
    ('FERTILIZANTE', 'ABONO', 'PLAGUICIDA', 'AGUA', 'SEMILLA', 'HERRAMIENTA', 'OTRO');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TYPE public.insumos_estado_enum AS ENUM ('ACTIVO', 'INACTIVO');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TYPE public.movimientos_insumo_tipo_enum AS ENUM ('ENTRADA', 'SALIDA', 'AJUSTE');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- -----------------------------------------------------------------------------
-- 1. Lote / plantación: etapa, número de árboles y edad
--    Si el lote ya está plantado y no se conoce la fecha exacta, el docente
--    ingresa la edad (años y meses) y el sistema guarda la fecha estimada.
-- -----------------------------------------------------------------------------
ALTER TABLE public.lotes
  ADD COLUMN IF NOT EXISTS etapa                  public.lotes_etapa_enum NOT NULL DEFAULT 'PLANTADO',
  ADD COLUMN IF NOT EXISTS cantidad_arboles       integer CHECK (cantidad_arboles >= 0),
  ADD COLUMN IF NOT EXISTS fecha_siembra          date,
  ADD COLUMN IF NOT EXISTS fecha_siembra_estimada boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS fecha_inicio_registro  date NOT NULL DEFAULT current_date,
  ADD COLUMN IF NOT EXISTS variedad               varchar(60);
COMMENT ON COLUMN public.lotes.fecha_siembra          IS 'Fecha de siembra o trasplante; de ella sale la edad de la plantación.';
COMMENT ON COLUMN public.lotes.fecha_siembra_estimada IS 'true si se calculó a partir de la edad que ingresó el docente.';
COMMENT ON COLUMN public.lotes.fecha_inicio_registro  IS 'Desde cuándo el sistema lleva el historial del lote.';

-- Datos actuales: se toman de las plantas ya registradas en cada lote
UPDATE public.lotes l SET fecha_siembra = p.minima
  FROM (SELECT lote_id, min(fecha_siembra) AS minima FROM public.plantas GROUP BY lote_id) p
 WHERE p.lote_id = l.id AND l.fecha_siembra IS NULL;
UPDATE public.lotes l SET cantidad_arboles = p.total
  FROM (SELECT lote_id, count(*) AS total FROM public.plantas GROUP BY lote_id) p
 WHERE p.lote_id = l.id AND l.cantidad_arboles IS NULL;

-- Un lote plantado debe tener fecha de siembra (NOT VALID: no bloquea los lotes viejos)
ALTER TABLE public.lotes DROP CONSTRAINT IF EXISTS chk_lotes_plantado_con_fecha;
ALTER TABLE public.lotes ADD CONSTRAINT chk_lotes_plantado_con_fecha
  CHECK (etapa <> 'PLANTADO' OR fecha_siembra IS NOT NULL) NOT VALID;
ALTER TABLE public.lotes DROP CONSTRAINT IF EXISTS chk_lotes_area;
ALTER TABLE public.lotes ADD CONSTRAINT chk_lotes_area
  CHECK (area_hectareas IS NULL OR area_hectareas > 0);

-- Edad de cada lote en meses (la usan el calendario y las recomendaciones)
CREATE OR REPLACE VIEW public.v_lotes_edad AS
SELECT l.id AS lote_id, l.codigo_lote, l.nombre_lote, l.etapa, l.cantidad_arboles,
       l.fecha_siembra, l.fecha_siembra_estimada,
       CASE WHEN l.etapa = 'PLANTADO' AND l.fecha_siembra IS NOT NULL THEN
         (extract(year FROM age(current_date, l.fecha_siembra)) * 12
        + extract(month FROM age(current_date, l.fecha_siembra)))::int
       END AS edad_meses
  FROM public.lotes l
 WHERE l.estado = 'ACTIVO';

-- -----------------------------------------------------------------------------
-- 2. Cursos: grupo de clase de un docente (carrera + periodo + semestre + paralelo)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.cursos (
  id         serial PRIMARY KEY,
  nombre     varchar(100) NOT NULL,                       -- p. ej. «Fruticultura 5.º A»
  carrera_id integer NOT NULL REFERENCES public.carreras(id),
  periodo    varchar(20)  NOT NULL,                       -- p. ej. «2026-2»
  semestre   smallint CHECK (semestre BETWEEN 1 AND 12),
  paralelo   varchar(5),
  docente_id integer NOT NULL REFERENCES public.usuarios(id),
  activo     boolean NOT NULL DEFAULT true,
  CONSTRAINT uq_cursos UNIQUE (carrera_id, periodo, semestre, paralelo, nombre)
);
-- Compatibilidad con la versión 2 de este script (la fecha de alta está en auditoria)
ALTER TABLE public.cursos DROP COLUMN IF EXISTS creado_at;
CREATE TABLE IF NOT EXISTS public.curso_estudiantes (
  curso_id      integer NOT NULL REFERENCES public.cursos(id) ON DELETE CASCADE,
  estudiante_id integer NOT NULL REFERENCES public.usuarios(id) ON DELETE CASCADE,
  PRIMARY KEY (curso_id, estudiante_id)
);
CREATE INDEX IF NOT EXISTS idx_curso_estudiantes_est ON public.curso_estudiantes (estudiante_id);

-- -----------------------------------------------------------------------------
-- 3. Tipos de actividad que faltan y cuáles consumen insumos
-- -----------------------------------------------------------------------------
ALTER TABLE public.tipos_tarea
  ADD COLUMN IF NOT EXISTS consume_insumos boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS color varchar(7);              -- color del evento en el calendario
INSERT INTO public.tipos_tarea (nombre_tarea, descripcion, estado) VALUES
  ('Poda',                  'Corte de ramas para formacion y sanidad de la planta', 'ACTIVO'),
  ('Control Fitosanitario', 'Prevencion y control de plagas y enfermedades',        'ACTIVO'),
  ('Control de Malezas',    'Limpieza de malezas alrededor de la planta',           'ACTIVO'),
  ('Polinizacion',          'Polinizacion manual de flores',                        'ACTIVO'),
  ('Embolsado de Frutos',   'Proteccion del fruto en desarrollo',                   'ACTIVO'),
  ('Floracion',             'Seguimiento de la etapa de floracion',                 'ACTIVO'),
  ('Fructificacion',        'Seguimiento de la formacion y desarrollo del fruto',   'ACTIVO')
ON CONFLICT (nombre_tarea) DO NOTHING;
UPDATE public.tipos_tarea SET consume_insumos = true
 WHERE nombre_tarea IN ('Siembra', 'Riego', 'Fertilizacion', 'Control Fitosanitario', 'Embolsado de Frutos');
UPDATE public.tipos_tarea t SET color = c.color
  FROM (VALUES ('Preparacion del Suelo', '#8D6E63'), ('Siembra', '#43A047'), ('Riego', '#1E88E5'),
               ('Fertilizacion', '#FB8C00'), ('Cosecha', '#FDD835'), ('Poda', '#6D4C41'),
               ('Control Fitosanitario', '#E53935'), ('Control de Malezas', '#7CB342'),
               ('Polinizacion', '#EC407A'), ('Embolsado de Frutos', '#8E24AA'),
               ('Floracion', '#F06292'), ('Fructificacion', '#26A69A')) AS c(nombre, color)
 WHERE t.nombre_tarea = c.nombre AND t.color IS NULL;

-- -----------------------------------------------------------------------------
-- 4. Recomendaciones del calendario (reglas por edad de la plantación y por mes)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.recomendaciones (
  id              serial PRIMARY KEY,
  titulo          varchar(150) NOT NULL UNIQUE,
  descripcion     text NOT NULL,
  tipo_tarea_id   integer NOT NULL REFERENCES public.tipos_tarea(id),
  etapa_lote      public.lotes_etapa_enum NOT NULL DEFAULT 'PLANTADO',
  edad_min_meses  integer NOT NULL DEFAULT 0 CHECK (edad_min_meses >= 0),
  edad_max_meses  integer CHECK (edad_max_meses IS NULL OR edad_max_meses >= edad_min_meses), -- NULL = sin tope
  mes_inicio      smallint NOT NULL DEFAULT 1  CHECK (mes_inicio BETWEEN 1 AND 12),
  mes_fin         smallint NOT NULL DEFAULT 12 CHECK (mes_fin BETWEEN 1 AND 12),          -- puede cruzar el año (11 → 2)
  frecuencia_dias integer CHECK (frecuencia_dias IS NULL OR frecuencia_dias > 0),          -- NULL = una vez por ventana
  prioridad       public.prioridad_enum NOT NULL DEFAULT 'MEDIA',
  fuente          varchar(200),
  activo          boolean NOT NULL DEFAULT true
);
COMMENT ON TABLE public.recomendaciones IS
  'Reglas: si el lote está en la etapa y la edad indicadas y el mes cae en [mes_inicio, mes_fin], se sugiere la actividad.';

-- Sugerencias que el docente descartó (para no volver a mostrarlas en ese mes)
CREATE TABLE IF NOT EXISTS public.recomendaciones_descartadas (
  lote_id          integer NOT NULL REFERENCES public.lotes(id) ON DELETE CASCADE,
  recomendacion_id integer NOT NULL REFERENCES public.recomendaciones(id) ON DELETE CASCADE,
  mes              date    NOT NULL CHECK (extract(day FROM mes) = 1),   -- primer día del mes
  descartado_por   integer REFERENCES public.usuarios(id) ON DELETE SET NULL,
  motivo           text,
  PRIMARY KEY (lote_id, recomendacion_id, mes)
);
-- Compatibilidad con la versión 2 de este script (la fecha está en auditoria)
ALTER TABLE public.recomendaciones_descartadas DROP COLUMN IF EXISTS fecha;

-- Reglas iniciales de EJEMPLO (El Carmen, Manabí: lluvias ≈ diciembre–mayo, seca ≈ junio–noviembre).
-- IMPORTANTE: validar edades, meses y frecuencias con el tutor o un ingeniero agrónomo antes de la defensa.
INSERT INTO public.recomendaciones
  (titulo, descripcion, tipo_tarea_id, etapa_lote, edad_min_meses, edad_max_meses, mes_inicio, mes_fin, frecuencia_dias, prioridad, fuente)
SELECT r.titulo, r.descripcion, t.id, r.etapa::public.lotes_etapa_enum, r.emin, r.emax, r.mi, r.mf, r.frec, r.prio::public.prioridad_enum,
       'Ejemplo inicial: pendiente de validación técnica'
  FROM (VALUES
    ('Preparar el terreno antes de las lluvias', 'Limpieza, hoyado y enmienda del suelo antes del inicio de la época lluviosa.',
       'Preparacion del Suelo', 'PREPARACION_TERRENO', 0, NULL, 9, 11, NULL, 'ALTA'),
    ('Trasplante al inicio de las lluvias', 'Sembrar al inicio de la época lluviosa para aprovechar la humedad del suelo.',
       'Siembra', 'PREPARACION_TERRENO', 0, NULL, 12, 2, NULL, 'ALTA'),
    ('Riego de plantas jóvenes en época seca', 'Las plantas menores de 3 años necesitan riego frecuente en la época seca.',
       'Riego', 'PLANTADO', 0, 36, 6, 11, 7, 'ALTA'),
    ('Riego de plantas en producción en época seca', 'Mantener la humedad del suelo durante floración y llenado del fruto.',
       'Riego', 'PLANTADO', 37, NULL, 6, 11, 10, 'MEDIA'),
    ('Fertilización de crecimiento', 'Fertilización fraccionada durante las lluvias en plantas en crecimiento.',
       'Fertilizacion', 'PLANTADO', 0, 36, 1, 5, 60, 'MEDIA'),
    ('Fertilización de producción', 'Fertilización fraccionada en plantas en producción.',
       'Fertilizacion', 'PLANTADO', 37, NULL, 1, 5, 60, 'MEDIA'),
    ('Control de malezas', 'Mantener limpia la zona de goteo de la planta.',
       'Control de Malezas', 'PLANTADO', 0, NULL, 1, 12, 30, 'BAJA'),
    ('Poda de formación', 'Formar la copa de la planta joven eliminando chupones y ramas mal ubicadas.',
       'Poda', 'PLANTADO', 6, 30, 6, 8, NULL, 'MEDIA'),
    ('Poda sanitaria y de mantenimiento', 'Eliminar ramas secas, enfermas o improductivas.',
       'Poda', 'PLANTADO', 31, NULL, 6, 8, NULL, 'MEDIA'),
    ('Prevención de antracnosis en lluvias', 'La humedad favorece la antracnosis: inspeccionar y aplicar control preventivo.',
       'Control Fitosanitario', 'PLANTADO', 0, NULL, 1, 5, 30, 'ALTA'),
    ('Monitoreo del perforador del fruto', 'Revisar frutos en desarrollo para detectar perforadores.',
       'Control Fitosanitario', 'PLANTADO', 31, NULL, 1, 12, 15, 'ALTA'),
    ('Registro de floración', 'Registrar el porcentaje de floración del lote.',
       'Floracion', 'PLANTADO', 31, NULL, 1, 12, 30, 'BAJA'),
    ('Polinización manual', 'Polinizar manualmente las flores para mejorar el cuajado del fruto.',
       'Polinizacion', 'PLANTADO', 31, NULL, 1, 12, 7, 'MEDIA'),
    ('Embolsado de frutos', 'Embolsar los frutos pequeños para protegerlos de plagas.',
       'Embolsado de Frutos', 'PLANTADO', 31, NULL, 1, 12, 15, 'MEDIA')
  ) AS r(titulo, descripcion, tipo, etapa, emin, emax, mi, mf, frec, prio)
  JOIN public.tipos_tarea t ON t.nombre_tarea = r.tipo
ON CONFLICT (titulo) DO NOTHING;

-- Recomendaciones que aplican HOY a cada lote (el backend las expande a fechas en el calendario)
CREATE OR REPLACE VIEW public.v_recomendaciones_lote AS
SELECT e.lote_id, e.nombre_lote, e.etapa, e.edad_meses, r.id AS recomendacion_id, r.titulo,
       r.descripcion, r.tipo_tarea_id, r.frecuencia_dias, r.prioridad, r.mes_inicio, r.mes_fin
  FROM public.v_lotes_edad e
  JOIN public.recomendaciones r
    ON r.activo AND r.etapa_lote = e.etapa
   AND (e.etapa = 'PREPARACION_TERRENO'
        OR (e.edad_meses >= r.edad_min_meses AND (r.edad_max_meses IS NULL OR e.edad_meses <= r.edad_max_meses)))
   AND CASE WHEN r.mes_inicio <= r.mes_fin
            THEN extract(month FROM current_date) BETWEEN r.mes_inicio AND r.mes_fin
            ELSE extract(month FROM current_date) >= r.mes_inicio OR extract(month FROM current_date) <= r.mes_fin
       END
 WHERE NOT EXISTS (SELECT 1 FROM public.recomendaciones_descartadas d
                    WHERE d.lote_id = e.lote_id AND d.recomendacion_id = r.id
                      AND d.mes = date_trunc('month', current_date)::date);

-- -----------------------------------------------------------------------------
-- 5. Planificaciones (eventos del calendario)
-- -----------------------------------------------------------------------------
-- Permite exigir que la planta elegida pertenezca al lote elegido
DO $$ BEGIN
  ALTER TABLE public.plantas ADD CONSTRAINT uq_plantas_id_lote UNIQUE (id, lote_id);
EXCEPTION WHEN duplicate_table OR duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS public.planificaciones (
  id               serial PRIMARY KEY,
  titulo           varchar(150) NOT NULL,
  tipo_tarea_id    integer NOT NULL REFERENCES public.tipos_tarea(id),
  lote_id          integer NOT NULL REFERENCES public.lotes(id),
  planta_id        integer,
  curso_id         integer REFERENCES public.cursos(id) ON DELETE SET NULL,
  fecha            date NOT NULL,
  fecha_fin        date,                                  -- si dura varios días
  hora_inicio      time,                                  -- NULL = todo el día
  hora_fin         time,
  serie_id         uuid,                                  -- eventos repetidos comparten serie
  recomendacion_id integer REFERENCES public.recomendaciones(id) ON DELETE SET NULL,
  estado           public.planificaciones_estado_enum NOT NULL DEFAULT 'ACTIVA',
  prioridad        public.prioridad_enum NOT NULL DEFAULT 'MEDIA',   -- la elige el docente
  observacion      text,
  creado_por       integer REFERENCES public.usuarios(id) ON DELETE SET NULL,
  CONSTRAINT chk_planif_fechas CHECK (fecha_fin IS NULL OR fecha_fin >= fecha),
  CONSTRAINT chk_planif_horas  CHECK (hora_fin IS NULL OR hora_inicio IS NULL OR hora_fin > hora_inicio),
  CONSTRAINT fk_planif_planta_del_lote FOREIGN KEY (planta_id, lote_id) REFERENCES public.plantas (id, lote_id)
);
CREATE INDEX IF NOT EXISTS idx_planif_fecha ON public.planificaciones (fecha);
CREATE INDEX IF NOT EXISTS idx_planif_lote  ON public.planificaciones (lote_id);
CREATE INDEX IF NOT EXISTS idx_planif_serie ON public.planificaciones (serie_id);
-- Compatibilidad con la versión 2 de este script (la fecha de alta está en auditoria)
ALTER TABLE public.planificaciones DROP COLUMN IF EXISTS creado_at;
-- Prioridad que elige el docente (versión 4). No confundir con «vencida», que la
-- calcula el sistema a partir de las fechas y el estado de las tareas.
ALTER TABLE public.planificaciones
  ADD COLUMN IF NOT EXISTS prioridad public.prioridad_enum NOT NULL DEFAULT 'MEDIA';
COMMENT ON COLUMN public.planificaciones.prioridad IS
  'Prioridad elegida por el docente (ALTA, MEDIA, BAJA). La urgencia o el atraso los calcula el sistema.';

-- -----------------------------------------------------------------------------
-- 6. tareas = asignación de una planificación a un estudiante
-- -----------------------------------------------------------------------------
ALTER TABLE public.tareas
  ADD COLUMN IF NOT EXISTS planificacion_id integer REFERENCES public.planificaciones(id),
  ADD COLUMN IF NOT EXISTS asignado_por integer REFERENCES public.usuarios(id) ON DELETE SET NULL;
-- Compatibilidad con la versión 2 de este script, que agregaba tareas.creado_at
-- (la tabla original no la tiene; la fecha de alta está en auditoria)
ALTER TABLE public.tareas DROP COLUMN IF EXISTS creado_at;
-- Cuándo se marcó como FINALIZADA (versión 5). Es un dato del negocio: permite
-- saber si se terminó a tiempo. La llena la API; NULL en las terminadas antes.
ALTER TABLE public.tareas ADD COLUMN IF NOT EXISTS fecha_finalizacion timestamptz;
COMMENT ON COLUMN public.tareas.fecha_finalizacion IS
  'Momento en que la tarea pasó a FINALIZADA (lo registra el trigger trg_tareas_fecha_finalizacion; NULL en tareas terminadas antes de la versión 5).';

-- La registra la base (versión 6), para que se guarde aunque la tarea se marque
-- sin pasar por la API (por ejemplo, la app móvil escribiendo directo).
--   · Pasa a FINALIZADA → ahora, salvo que quien escribe mande la fecha real.
--   · Deja de estar FINALIZADA → se borra.
--   · Otro cambio en una tarea ya terminada → se conserva.
CREATE OR REPLACE FUNCTION public.tareas_fecha_finalizacion() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.estado = 'FINALIZADA' THEN
    IF TG_OP = 'INSERT' OR OLD.estado IS DISTINCT FROM 'FINALIZADA' THEN
      NEW.fecha_finalizacion := coalesce(NEW.fecha_finalizacion, now());
    END IF;
  ELSE
    NEW.fecha_finalizacion := NULL;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_tareas_fecha_finalizacion ON public.tareas;
CREATE TRIGGER trg_tareas_fecha_finalizacion
  BEFORE INSERT OR UPDATE OF estado, fecha_finalizacion ON public.tareas
  FOR EACH ROW EXECUTE FUNCTION public.tareas_fecha_finalizacion();
COMMENT ON COLUMN public.tareas.usuario_id       IS 'Estudiante responsable de ejecutar la actividad.';
COMMENT ON COLUMN public.tareas.asignado_por     IS 'Docente o administrador que asignó la actividad.';
COMMENT ON COLUMN public.tareas.planificacion_id IS 'Evento del calendario del que sale esta asignación (NULL en tareas antiguas).';
CREATE UNIQUE INDEX IF NOT EXISTS uq_tareas_planif_usuario
  ON public.tareas (planificacion_id, usuario_id) WHERE planificacion_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_tareas_fecha_inicio ON public.tareas (fecha_inicio);
CREATE INDEX IF NOT EXISTS idx_tareas_estado       ON public.tareas (estado);
CREATE INDEX IF NOT EXISTS idx_tareas_usuario      ON public.tareas (usuario_id);

ALTER TABLE public.tareas DROP CONSTRAINT IF EXISTS chk_tareas_fechas;
ALTER TABLE public.tareas ADD CONSTRAINT chk_tareas_fechas
  CHECK (fecha_fin IS NULL OR fecha_inicio IS NULL OR fecha_fin >= fecha_inicio);
ALTER TABLE public.tareas DROP CONSTRAINT IF EXISTS fk_tareas_planta_del_lote;
ALTER TABLE public.tareas ADD CONSTRAINT fk_tareas_planta_del_lote
  FOREIGN KEY (planta_id, lote_id) REFERENCES public.plantas (id, lote_id);

-- -----------------------------------------------------------------------------
-- 7. Insumos: lo planificado va en la planificación y lo gastado, en cada tarea
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.insumos (
  id           serial PRIMARY KEY,
  nombre       varchar(100) NOT NULL UNIQUE,
  categoria    public.insumos_categoria_enum NOT NULL,
  unidad       varchar(20)  NOT NULL,                     -- kg, L, unidad, saco…
  stock_actual numeric(12,2) NOT NULL DEFAULT 0 CHECK (stock_actual >= 0),
  stock_minimo numeric(12,2) NOT NULL DEFAULT 0 CHECK (stock_minimo >= 0),
  estado       public.insumos_estado_enum NOT NULL DEFAULT 'ACTIVO'
);
-- Compatibilidad con la versión 2 de este script (la fecha de alta está en auditoria)
ALTER TABLE public.insumos DROP COLUMN IF EXISTS creado_at;

CREATE TABLE IF NOT EXISTS public.planificacion_insumos (
  planificacion_id     integer NOT NULL REFERENCES public.planificaciones(id) ON DELETE CASCADE,
  insumo_id            integer NOT NULL REFERENCES public.insumos(id),
  cantidad_planificada numeric(12,2) NOT NULL CHECK (cantidad_planificada > 0),
  PRIMARY KEY (planificacion_id, insumo_id)
);

CREATE TABLE IF NOT EXISTS public.tarea_insumos (
  id             serial PRIMARY KEY,
  tarea_id       integer NOT NULL REFERENCES public.tareas(id) ON DELETE CASCADE,
  insumo_id      integer NOT NULL REFERENCES public.insumos(id),
  cantidad_usada numeric(12,2) CHECK (cantidad_usada >= 0),
  registrado_por integer REFERENCES public.usuarios(id) ON DELETE SET NULL,
  fecha_uso      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_tarea_insumo UNIQUE (tarea_id, insumo_id)
);
-- Compatibilidad con la versión 1 de este script (lo planificado pasó a planificacion_insumos)
ALTER TABLE public.tarea_insumos DROP COLUMN IF EXISTS cantidad_planificada;

CREATE TABLE IF NOT EXISTS public.movimientos_insumo (
  id              serial PRIMARY KEY,
  insumo_id       integer NOT NULL REFERENCES public.insumos(id),
  tipo            public.movimientos_insumo_tipo_enum NOT NULL,
  cantidad        numeric(12,2) NOT NULL CHECK (cantidad > 0),
  tarea_insumo_id integer REFERENCES public.tarea_insumos(id) ON DELETE SET NULL,
  usuario_id      integer REFERENCES public.usuarios(id) ON DELETE SET NULL,
  observacion     text,
  fecha           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_tarea_insumos_insumo      ON public.tarea_insumos (insumo_id);
CREATE INDEX IF NOT EXISTS idx_movimientos_insumo_insumo ON public.movimientos_insumo (insumo_id);

-- -----------------------------------------------------------------------------
-- 8. Alertas del panel de decisiones rápidas (se calculan al momento, no se guardan)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE VIEW public.v_alertas_agro AS
-- Actividades vencidas sin terminar (una alerta por actividad, no por estudiante)
SELECT 'TAREA_VENCIDA'::text AS tipo, 'ALTA'::text AS nivel,
       tt.nombre_tarea || ' vencida en ' || l.nombre_lote AS titulo,
       CASE WHEN count(*) = 1 THEN min(u.nombres || ' ' || u.apellidos)
            ELSE count(*) || ' estudiantes' END
         || ' sin terminar · venció el ' || to_char(max(t.fecha_fin), 'DD/MM/YYYY') AS detalle,
       min(t.id) AS referencia_id, t.lote_id, max(t.fecha_fin) AS fecha
  FROM public.tareas t
  JOIN public.tipos_tarea tt ON tt.id = t.tipo_tarea_id
  JOIN public.lotes l ON l.id = t.lote_id
  JOIN public.usuarios u ON u.id = t.usuario_id
 WHERE t.fecha_fin < current_date AND t.estado::text NOT IN ('FINALIZADA', 'CANCELADA')
 GROUP BY coalesce(t.planificacion_id, -t.id), t.lote_id, l.nombre_lote, tt.nombre_tarea
UNION ALL
-- Insumos por debajo del stock mínimo
SELECT 'STOCK_BAJO', 'ALTA', i.nombre || ' bajo el mínimo',
       'Quedan ' || i.stock_actual || ' ' || i.unidad || ' (mínimo ' || i.stock_minimo || ')',
       i.id, NULL, current_date
  FROM public.insumos i
 WHERE i.estado = 'ACTIVO' AND i.stock_actual <= i.stock_minimo AND i.stock_minimo > 0
UNION ALL
-- Lo planificado para los próximos 7 días no alcanza con el stock actual
SELECT 'STOCK_INSUFICIENTE', 'ALTA', i.nombre || ' no alcanza para esta semana',
       'Se necesitan ' || sum(pi.cantidad_planificada) || ' ' || i.unidad || ' y hay ' || i.stock_actual,
       i.id, NULL, min(p.fecha)
  FROM public.planificacion_insumos pi
  JOIN public.planificaciones p ON p.id = pi.planificacion_id
  JOIN public.insumos i ON i.id = pi.insumo_id
 WHERE p.estado = 'ACTIVA' AND p.fecha BETWEEN current_date AND current_date + 7
 GROUP BY i.id, i.nombre, i.unidad, i.stock_actual
HAVING sum(pi.cantidad_planificada) > i.stock_actual
UNION ALL
-- Actividades de los próximos 7 días que aún no tienen estudiantes
SELECT 'SIN_ASIGNAR', 'MEDIA', p.titulo || ' sin estudiantes asignados',
       l.nombre_lote || ' · ' || to_char(p.fecha, 'DD/MM/YYYY'), p.id, p.lote_id, p.fecha
  FROM public.planificaciones p
  JOIN public.lotes l ON l.id = p.lote_id
 WHERE p.estado = 'ACTIVA' AND p.fecha BETWEEN current_date AND current_date + 7
   AND NOT EXISTS (SELECT 1 FROM public.tareas t WHERE t.planificacion_id = p.id)
UNION ALL
-- Lotes activos sin ninguna actividad terminada en los últimos 15 días
-- (los registrados hace menos de 15 días todavía no cuentan)
SELECT 'LOTE_SIN_ACTIVIDAD', 'MEDIA', l.nombre_lote || ' sin actividad reciente',
       coalesce('Última actividad: ' || to_char(max(t.fecha_fin), 'DD/MM/YYYY'), 'Sin actividades registradas'),
       l.id, l.id, max(t.fecha_fin)
  FROM public.lotes l
  LEFT JOIN public.tareas t ON t.lote_id = l.id AND t.estado::text = 'FINALIZADA'
 WHERE l.estado = 'ACTIVO' AND l.fecha_inicio_registro < current_date - 15
 GROUP BY l.id, l.nombre_lote
HAVING max(t.fecha_fin) IS NULL OR max(t.fecha_fin) < current_date - 15
UNION ALL
-- Recomendaciones de prioridad alta de este mes que aún no se han planificado
-- (una alerta por recomendación, con los lotes a los que aplica)
SELECT 'RECOMENDACION', 'MEDIA',
       r.titulo || CASE WHEN count(*) = 1 THEN ' en ' || min(r.nombre_lote) ELSE ' en ' || count(*) || ' lotes' END,
       CASE WHEN count(*) = 1 THEN min(r.descripcion)
            ELSE string_agg(r.nombre_lote, ', ' ORDER BY r.nombre_lote) END,
       r.recomendacion_id, CASE WHEN count(*) = 1 THEN min(r.lote_id) END, current_date
  FROM public.v_recomendaciones_lote r
 WHERE r.prioridad = 'ALTA'
   AND NOT EXISTS (SELECT 1 FROM public.planificaciones p
                    WHERE p.lote_id = r.lote_id AND p.recomendacion_id = r.recomendacion_id
                      AND p.estado = 'ACTIVA'
                      AND p.fecha >= date_trunc('month', current_date))
 GROUP BY r.recomendacion_id, r.titulo;

-- -----------------------------------------------------------------------------
-- 9. Permisos nuevos del módulo (rol DOCENTE; ADMINISTRADOR ya tiene todos)
-- -----------------------------------------------------------------------------
INSERT INTO public.permisos (codigo, modulo, nombre, descripcion) VALUES
  ('AGRO_INSUMOS', 'Gestión agronómica', 'Gestionar insumos',
   'Registrar insumos agrícolas, sus entradas de stock y consultar su consumo por actividad.'),
  ('AGRO_CURSOS', 'Gestión agronómica', 'Gestionar cursos',
   'Crear cursos e inscribir estudiantes para asignarles actividades en grupo.'),
  ('AGRO_RECOMENDACIONES', 'Gestión agronómica', 'Gestionar recomendaciones',
   'Configurar las reglas de recomendaciones del calendario según la edad del cultivo y el mes.'),
  ('AGRO_DASHBOARD', 'Gestión agronómica', 'Panel de decisiones',
   'Ver el panel de inicio con alertas e indicadores del cultivo.')
ON CONFLICT (codigo) DO NOTHING;
INSERT INTO public.rol_permisos (rol_id, permiso_id)
SELECT r.id, p.id FROM public.roles r, public.permisos p
 WHERE r.nombre_rol = 'DOCENTE'
   AND p.codigo IN ('AGRO_INSUMOS', 'AGRO_CURSOS', 'AGRO_RECOMENDACIONES', 'AGRO_DASHBOARD')
ON CONFLICT DO NOTHING;

-- -----------------------------------------------------------------------------
-- 11. Ajustes de la versión 7 (revisión de la base del 26/10)
-- -----------------------------------------------------------------------------
-- Estados obligatorios con su valor por defecto (antes aceptaban NULL).
UPDATE public.tareas      SET estado = 'PENDIENTE'    WHERE estado IS NULL;
UPDATE public.lotes       SET estado = 'ACTIVO'       WHERE estado IS NULL;
UPDATE public.tipos_tarea SET estado = 'ACTIVO'       WHERE estado IS NULL;
UPDATE public.plantas     SET estado_planta = 'ACTIVA' WHERE estado_planta IS NULL;
ALTER TABLE public.tareas      ALTER COLUMN estado SET DEFAULT 'PENDIENTE', ALTER COLUMN estado SET NOT NULL;
ALTER TABLE public.lotes       ALTER COLUMN estado SET DEFAULT 'ACTIVO', ALTER COLUMN estado SET NOT NULL;
ALTER TABLE public.tipos_tarea ALTER COLUMN estado SET DEFAULT 'ACTIVO', ALTER COLUMN estado SET NOT NULL;
ALTER TABLE public.plantas     ALTER COLUMN estado_planta SET DEFAULT 'ACTIVA', ALTER COLUMN estado_planta SET NOT NULL;

-- La regla «lote plantado con fecha de siembra» se creó NOT VALID para no
-- bloquear lotes viejos; se valida solo si ya no queda ninguno que la incumpla.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.lotes WHERE etapa = 'PLANTADO' AND fecha_siembra IS NULL) THEN
    ALTER TABLE public.lotes VALIDATE CONSTRAINT chk_lotes_plantado_con_fecha;
  ELSE
    RAISE NOTICE 'chk_lotes_plantado_con_fecha sigue sin validar: hay lotes plantados sin fecha de siembra';
  END IF;
END $$;

-- Índices de las llaves foráneas que no tenían (consultas y borrados en cascada).
CREATE INDEX IF NOT EXISTS idx_cursos_docente                 ON public.cursos (docente_id);
CREATE INDEX IF NOT EXISTS idx_planif_creado_por              ON public.planificaciones (creado_por);
CREATE INDEX IF NOT EXISTS idx_planif_curso                   ON public.planificaciones (curso_id);
CREATE INDEX IF NOT EXISTS idx_planif_recomendacion           ON public.planificaciones (recomendacion_id);
CREATE INDEX IF NOT EXISTS idx_planif_tipo_tarea              ON public.planificaciones (tipo_tarea_id);
CREATE INDEX IF NOT EXISTS idx_planif_insumos_insumo          ON public.planificacion_insumos (insumo_id);
CREATE INDEX IF NOT EXISTS idx_recomendaciones_tipo_tarea     ON public.recomendaciones (tipo_tarea_id);
CREATE INDEX IF NOT EXISTS idx_rec_descartadas_recomendacion  ON public.recomendaciones_descartadas (recomendacion_id);
CREATE INDEX IF NOT EXISTS idx_rec_descartadas_descartado_por ON public.recomendaciones_descartadas (descartado_por);
CREATE INDEX IF NOT EXISTS idx_tareas_asignado_por            ON public.tareas (asignado_por);
CREATE INDEX IF NOT EXISTS idx_tarea_insumos_registrado_por   ON public.tarea_insumos (registrado_por);
CREATE INDEX IF NOT EXISTS idx_movimientos_insumo_tarea       ON public.movimientos_insumo (tarea_insumo_id);
CREATE INDEX IF NOT EXISTS idx_movimientos_insumo_usuario     ON public.movimientos_insumo (usuario_id);
-- Control de acceso (también de este módulo): solo índices, sin cambiar columnas.
CREATE INDEX IF NOT EXISTS idx_rol_permisos_permiso           ON public.rol_permisos (permiso_id);
CREATE INDEX IF NOT EXISTS idx_carrera_permisos_permiso       ON public.carrera_permisos (permiso_id);
CREATE INDEX IF NOT EXISTS idx_usuario_permisos_permiso       ON public.usuario_permisos (permiso_id);
CREATE INDEX IF NOT EXISTS idx_usuarios_creado_por            ON public.usuarios (creado_por);

-- -----------------------------------------------------------------------------
-- 12. Terrenos (versión 8): un terreno es una cuadrícula de árboles
--     (columnas × filas, con su marco de plantación) que se reparte en lotes
--     rectangulares; cada celda de un lote plantado es una planta con su posición.
--     Referencia: guanábana a 5×5 m o 6×6 m (≈ 400 o 278 árboles por hectárea).
-- -----------------------------------------------------------------------------
DO $$ BEGIN
  CREATE TYPE public.terrenos_estado_enum AS ENUM ('ACTIVO', 'RETIRADO');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS public.terrenos (
  id                  serial PRIMARY KEY,
  codigo              varchar(20)  NOT NULL UNIQUE,                 -- p. ej. «T001»
  nombre              varchar(100) NOT NULL,
  ubicacion           varchar(150),
  columnas            smallint NOT NULL CHECK (columnas BETWEEN 1 AND 200),   -- árboles por fila
  filas               smallint NOT NULL CHECK (filas BETWEEN 1 AND 200),
  distancia_plantas_m numeric(4,2) NOT NULL DEFAULT 5 CHECK (distancia_plantas_m > 0),  -- dentro de la fila
  distancia_filas_m   numeric(4,2) NOT NULL DEFAULT 5 CHECK (distancia_filas_m > 0),    -- entre filas
  estado              public.terrenos_estado_enum NOT NULL DEFAULT 'ACTIVO',
  fecha_retiro        date,
  motivo_retiro       text,
  observacion         text,
  CONSTRAINT chk_terrenos_retiro CHECK (estado <> 'RETIRADO' OR fecha_retiro IS NOT NULL)
);
COMMENT ON TABLE public.terrenos IS
  'Terreno de cultivo: cuadrícula de columnas × filas de árboles; largo, ancho y área se calculan con el marco de plantación.';

-- Posición del lote dentro de la cuadrícula del terreno (NULL en los lotes anteriores a la versión 8)
ALTER TABLE public.lotes
  ADD COLUMN IF NOT EXISTS terreno_id  integer REFERENCES public.terrenos(id),
  ADD COLUMN IF NOT EXISTS fila_inicio smallint,
  ADD COLUMN IF NOT EXISTS fila_fin    smallint,
  ADD COLUMN IF NOT EXISTS col_inicio  smallint,
  ADD COLUMN IF NOT EXISTS col_fin     smallint;
ALTER TABLE public.lotes DROP CONSTRAINT IF EXISTS chk_lotes_rectangulo;
ALTER TABLE public.lotes ADD CONSTRAINT chk_lotes_rectangulo CHECK (
  (fila_inicio IS NULL AND fila_fin IS NULL AND col_inicio IS NULL AND col_fin IS NULL)
  OR (terreno_id IS NOT NULL AND fila_inicio >= 1 AND fila_fin >= fila_inicio
      AND col_inicio >= 1 AND col_fin >= col_inicio));
CREATE INDEX IF NOT EXISTS idx_lotes_terreno ON public.lotes (terreno_id);

-- Posición de cada planta en la cuadrícula del terreno
ALTER TABLE public.plantas
  ADD COLUMN IF NOT EXISTS fila    smallint,
  ADD COLUMN IF NOT EXISTS columna smallint;
ALTER TABLE public.plantas DROP CONSTRAINT IF EXISTS chk_plantas_posicion;
ALTER TABLE public.plantas ADD CONSTRAINT chk_plantas_posicion CHECK (
  (fila IS NULL AND columna IS NULL) OR (fila >= 1 AND columna >= 1));
CREATE UNIQUE INDEX IF NOT EXISTS uq_plantas_posicion
  ON public.plantas (lote_id, fila, columna) WHERE fila IS NOT NULL;

-- La base garantiza (aunque el lote lo cree otro módulo) que un lote activo cabe
-- en su terreno y no se monta sobre otro lote activo del mismo terreno.
CREATE OR REPLACE FUNCTION public.lotes_validar_rectangulo() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE t record;
BEGIN
  IF NEW.terreno_id IS NULL OR NEW.fila_inicio IS NULL OR NEW.estado <> 'ACTIVO' THEN
    RETURN NEW;
  END IF;
  SELECT columnas, filas, estado INTO t FROM public.terrenos WHERE id = NEW.terreno_id;
  IF t.estado <> 'ACTIVO' THEN
    RAISE EXCEPTION USING ERRCODE = 'check_violation', CONSTRAINT = 'chk_lotes_terreno_activo',
      MESSAGE = 'El terreno está retirado';
  END IF;
  IF NEW.fila_fin > t.filas OR NEW.col_fin > t.columnas THEN
    RAISE EXCEPTION USING ERRCODE = 'check_violation', CONSTRAINT = 'chk_lotes_dentro_terreno',
      MESSAGE = 'El lote se sale del terreno';
  END IF;
  IF EXISTS (SELECT 1 FROM public.lotes o
              WHERE o.terreno_id = NEW.terreno_id AND o.id <> NEW.id AND o.estado = 'ACTIVO'
                AND o.fila_inicio <= NEW.fila_fin AND NEW.fila_inicio <= o.fila_fin
                AND o.col_inicio <= NEW.col_fin AND NEW.col_inicio <= o.col_fin) THEN
    RAISE EXCEPTION USING ERRCODE = 'check_violation', CONSTRAINT = 'chk_lotes_sin_solape',
      MESSAGE = 'El lote se monta sobre otro lote del terreno';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_lotes_validar_rectangulo ON public.lotes;
CREATE TRIGGER trg_lotes_validar_rectangulo
  BEFORE INSERT OR UPDATE OF terreno_id, fila_inicio, fila_fin, col_inicio, col_fin, estado ON public.lotes
  FOR EACH ROW EXECUTE FUNCTION public.lotes_validar_rectangulo();

-- -----------------------------------------------------------------------------
-- 13. Tarea completa (versión 9): qué app registra cada tipo de tarea, qué datos
--     devuelve el estudiante (etiqueta de cada columna genérica de «registros»)
--     y sobre qué plantas concretas es una actividad.
-- -----------------------------------------------------------------------------
DO $$ BEGIN
  CREATE TYPE public.app_registro_enum AS ENUM ('PRODUCCION', 'SANIDAD');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
ALTER TABLE public.tipos_tarea
  ADD COLUMN IF NOT EXISTS app_registro public.app_registro_enum NOT NULL DEFAULT 'PRODUCCION';
COMMENT ON COLUMN public.tipos_tarea.app_registro IS
  'App donde el estudiante registra la tarea: PRODUCCION (Jordan) o SANIDAD (Abad, inspecciones).';

-- Las inspecciones las registra la app de Sanidad (sustituye a los tipos que Sanidad creaba por su cuenta)
INSERT INTO public.tipos_tarea (nombre_tarea, descripcion, estado, consume_insumos, color, app_registro)
VALUES ('Inspeccion Fitosanitaria', 'Revision de plantas para detectar plagas y enfermedades (se registra en la app de Sanidad)',
        'ACTIVO', false, '#B71C1C', 'SANIDAD')
ON CONFLICT (nombre_tarea) DO NOTHING;

-- Etiqueta de cada columna genérica de «registros» según el tipo de tarea.
-- Las iniciales son EJEMPLOS a confirmar con Producción (Jordan); lo que gasta de
-- insumos ya va en tarea_insumos y no se repite aquí.
CREATE TABLE IF NOT EXISTS public.tipos_tarea_campos (
  id            serial PRIMARY KEY,
  tipo_tarea_id integer NOT NULL REFERENCES public.tipos_tarea(id) ON DELETE CASCADE,
  campo         varchar(20) NOT NULL CHECK (campo IN ('entero_1', 'entero_2', 'entero_3', 'decimal_1', 'decimal_2',
                                                     'texto_1', 'texto_2', 'fecha_1', 'fecha_2')),
  etiqueta      varchar(80) NOT NULL,
  unidad        varchar(20),
  obligatorio   boolean NOT NULL DEFAULT false,
  orden         smallint NOT NULL DEFAULT 0,
  CONSTRAINT uq_tipos_tarea_campo UNIQUE (tipo_tarea_id, campo)
);
COMMENT ON TABLE public.tipos_tarea_campos IS
  'Qué significa cada columna genérica de registros (entero_1, decimal_1, texto_1…) para cada tipo de tarea.';

INSERT INTO public.tipos_tarea_campos (tipo_tarea_id, campo, etiqueta, unidad, obligatorio, orden)
SELECT t.id, c.campo, c.etiqueta, c.unidad, c.obligatorio, c.orden
  FROM (VALUES
    ('Preparacion del Suelo', 'texto_1',   'Tipo de suelo',              NULL,  false, 1),
    ('Preparacion del Suelo', 'decimal_1', 'Área trabajada',             'ha',  false, 2),
    ('Preparacion del Suelo', 'entero_1',  'Hoyos o surcos preparados',  'u',   false, 3),
    ('Siembra',               'entero_1',  'Plantas sembradas',          'u',   true,  1),
    ('Siembra',               'texto_1',   'Material sembrado',          NULL,  false, 2),
    ('Riego',                 'decimal_1', 'Agua aplicada',              'L',   true,  1),
    ('Riego',                 'texto_1',   'Método de riego',            NULL,  false, 2),
    ('Riego',                 'entero_1',  'Duración',                   'min', false, 3),
    ('Fertilizacion',         'texto_1',   'Producto aplicado',          NULL,  true,  1),
    ('Fertilizacion',         'decimal_1', 'Cantidad aplicada',          'kg',  false, 2),
    ('Cosecha',               'entero_1',  'Frutos cosechados',          'u',   true,  1),
    ('Cosecha',               'decimal_1', 'Peso cosechado',             'kg',  true,  2),
    ('Cosecha',               'entero_2',  'Frutos descartados',         'u',   false, 3),
    ('Cosecha',               'texto_1',   'Estado de madurez',          NULL,  false, 4),
    ('Poda',                  'entero_1',  'Plantas podadas',            'u',   false, 1),
    ('Poda',                  'texto_1',   'Tipo de poda',               NULL,  false, 2),
    ('Control Fitosanitario', 'entero_1',  'Plantas tratadas',           'u',   false, 1),
    ('Control Fitosanitario', 'texto_1',   'Plaga o enfermedad tratada', NULL,  true,  2),
    ('Control Fitosanitario', 'texto_2',   'Método de aplicación',       NULL,  false, 3),
    ('Control de Malezas',    'decimal_1', 'Área desmalezada',           'm²',  false, 1),
    ('Control de Malezas',    'texto_1',   'Método',                     NULL,  false, 2),
    ('Polinizacion',          'entero_1',  'Flores polinizadas',         'u',   true,  1),
    ('Polinizacion',          'texto_1',   'Método',                     NULL,  false, 2),
    ('Embolsado de Frutos',   'entero_1',  'Frutos embolsados',          'u',   true,  1),
    ('Floracion',             'entero_1',  'Plantas en floración',       'u',   true,  1),
    ('Floracion',             'entero_2',  'Flores por planta',          'u',   false, 2),
    ('Fructificacion',        'entero_1',  'Plantas con frutos',         'u',   true,  1),
    ('Fructificacion',        'entero_2',  'Frutos cuajados',            'u',   false, 2)
  ) AS c(tipo, campo, etiqueta, unidad, obligatorio, orden)
  JOIN public.tipos_tarea t ON t.nombre_tarea = c.tipo
ON CONFLICT (tipo_tarea_id, campo) DO NOTHING;

-- Plantas concretas de una actividad (sin filas = todo el lote)
CREATE TABLE IF NOT EXISTS public.planificacion_plantas (
  planificacion_id integer NOT NULL REFERENCES public.planificaciones(id) ON DELETE CASCADE,
  planta_id        integer NOT NULL REFERENCES public.plantas(id),
  PRIMARY KEY (planificacion_id, planta_id)
);
CREATE INDEX IF NOT EXISTS idx_planif_plantas_planta ON public.planificacion_plantas (planta_id);

-- Las actividades de antes que apuntaban a una planta pasan a la tabla nueva.
INSERT INTO public.planificacion_plantas (planificacion_id, planta_id)
SELECT id, planta_id FROM public.planificaciones WHERE planta_id IS NOT NULL
ON CONFLICT DO NOTHING;

-- -----------------------------------------------------------------------------
-- 14. Sanidad (versión 10), según lo acordado con Abad el 26/10:
--     · Sanidad registra en SU tabla fito_afectaciones (bitácora de eventos
--       DETECCION / TRATAMIENTO / SEGUIMIENTO); ya no escribe en tareas ni registros.
--     · El ERP crea las inspecciones, las reinspecciones y los tratamientos como
--       actividades del calendario; las registra la app de Sanidad.
--     · El ERP sugiere la reinspección según los días que fija el docente.
--     Contrato de las tablas de Sanidad: sql/contrato_sanidad_referencia.sql.
-- -----------------------------------------------------------------------------
-- Tratar una afectación concreta (lo registra Sanidad). El «Control Fitosanitario»
-- preventivo y programado sigue en la app de Producción.
INSERT INTO public.tipos_tarea (nombre_tarea, descripcion, estado, consume_insumos, color, app_registro)
VALUES ('Tratamiento Fitosanitario',
        'Tratamiento de una afectacion detectada por Sanidad (se registra en la app de Sanidad)',
        'ACTIVO', true, '#E65100', 'SANIDAD')
ON CONFLICT (nombre_tarea) DO NOTHING;

-- Cada cuántos días se sugiere reinspeccionar una afectación abierta, según su
-- severidad (cuenta desde el último evento que registró Sanidad).
-- Los valores iniciales son EJEMPLOS: los ajusta el docente desde el ERP.
CREATE TABLE IF NOT EXISTS public.reinspeccion_dias (
  severidad varchar(10) PRIMARY KEY CHECK (severidad IN ('LEVE', 'MODERADA', 'SEVERA')),
  dias      smallint NOT NULL CHECK (dias BETWEEN 1 AND 90)
);
COMMENT ON TABLE public.reinspeccion_dias IS
  'Días tras el último evento de una afectación (Sanidad) para sugerir su reinspección en el calendario.';
INSERT INTO public.reinspeccion_dias (severidad, dias)
VALUES ('LEVE', 15), ('MODERADA', 7), ('SEVERA', 3)
ON CONFLICT (severidad) DO NOTHING;

-- Lectura de terrenos, lotes, plantas e insumos para quien no los gestiona
-- (estudiantes, y las apps de Producción y Sanidad que trabajan con su sesión).
INSERT INTO public.permisos (codigo, modulo, nombre, descripcion) VALUES
  ('AGRO_CONSULTAR', 'Gestión agronómica', 'Consultar lotes, plantas e insumos',
   'Ver terrenos, lotes, plantas e insumos sin poder cambiarlos (lo usan las apps de Producción y Sanidad).')
ON CONFLICT (codigo) DO NOTHING;
INSERT INTO public.rol_permisos (rol_id, permiso_id)
SELECT r.id, p.id FROM public.roles r, public.permisos p
 WHERE r.nombre_rol IN ('ESTUDIANTE', 'DOCENTE') AND p.codigo = 'AGRO_CONSULTAR'
ON CONFLICT DO NOTHING;

-- -----------------------------------------------------------------------------
-- 15. Producción (versión 11), según el documento de Jordan del 26/10:
--     · registros: una fila por tarea y por planta, con quién la hizo, cuándo
--       llegó y un uuid del celular (evita duplicados al sincronizar sin conexión).
--     · tipos_tarea_campos: opciones de los campos de lista, fecha_1 = fecha de
--       realización y las etiquetas finales de Producción. Tipo nuevo «Madurez».
--     · El rol ESTUDIANTE recibe PROD_TAREAS (lo exige la app de Producción).
-- -----------------------------------------------------------------------------
ALTER TABLE public.registros
  ADD COLUMN IF NOT EXISTS planta_id      integer REFERENCES public.plantas(id),
  ADD COLUMN IF NOT EXISTS usuario_id     integer REFERENCES public.usuarios(id),
  ADD COLUMN IF NOT EXISTS fecha_registro timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS uuid           uuid;
-- Si Producción ya la había creado sin zona horaria, se convierte (hora de Ecuador)
DO $$ BEGIN
  IF (SELECT data_type FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'registros' AND column_name = 'fecha_registro')
     = 'timestamp without time zone' THEN
    ALTER TABLE public.registros
      ALTER COLUMN fecha_registro TYPE timestamptz USING fecha_registro AT TIME ZONE 'America/Guayaquil';
    UPDATE public.registros SET fecha_registro = now() WHERE fecha_registro IS NULL;
    ALTER TABLE public.registros ALTER COLUMN fecha_registro SET DEFAULT now(),
                                 ALTER COLUMN fecha_registro SET NOT NULL;
  END IF;
END $$;
UPDATE public.registros SET estado = 'REGISTRADO' WHERE estado IS NULL;
ALTER TABLE public.registros ALTER COLUMN estado SET NOT NULL;
COMMENT ON COLUMN public.registros.planta_id      IS 'Planta del registro (una fila por tarea y planta). NULL = registro de toda la tarea.';
COMMENT ON COLUMN public.registros.usuario_id     IS 'Estudiante que registró; debe ser el de la tarea (lo completa la base si llega vacío).';
COMMENT ON COLUMN public.registros.fecha_registro IS 'Momento en que el registro llegó a la base.';
COMMENT ON COLUMN public.registros.uuid           IS 'Identificador generado en el celular: evita duplicados al sincronizar sin conexión.';

CREATE UNIQUE INDEX IF NOT EXISTS uq_registros_uuid ON public.registros (uuid);
CREATE INDEX IF NOT EXISTS idx_registros_planta  ON public.registros (planta_id);
CREATE INDEX IF NOT EXISTS idx_registros_usuario ON public.registros (usuario_id);
-- Solo un registro por revisar por tarea y planta: la corrección es un UPDATE de ese
-- registro (o uno nuevo si el anterior se anuló).
CREATE UNIQUE INDEX IF NOT EXISTS uq_registros_pendiente_por_planta
  ON public.registros (tarea_id, coalesce(planta_id, 0)) WHERE estado = 'REGISTRADO';

-- El registro debe ser del estudiante de la tarea y de una planta de esa tarea:
-- del lote de la tarea y, si la actividad eligió plantas, una de ellas.
CREATE OR REPLACE FUNCTION public.registros_validar()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  t record;
BEGIN
  SELECT ta.usuario_id, ta.lote_id, ta.planta_id, ta.planificacion_id INTO t
    FROM public.tareas ta WHERE ta.id = NEW.tarea_id;
  IF NOT FOUND THEN
    RETURN NEW;  -- la FK de tarea_id da el error
  END IF;
  IF NEW.usuario_id IS NULL THEN
    NEW.usuario_id := t.usuario_id;
  ELSIF NEW.usuario_id <> t.usuario_id THEN
    RAISE EXCEPTION 'El registro debe ser del estudiante asignado a la tarea %', NEW.tarea_id
      USING ERRCODE = 'check_violation';
  END IF;
  -- Sin planta = registro de todo el lote: solo si la actividad no marcó plantas (v12)
  IF NEW.planta_id IS NULL AND EXISTS (SELECT 1 FROM public.planificacion_plantas pp
                                        WHERE pp.planificacion_id = t.planificacion_id) THEN
    RAISE EXCEPTION 'La actividad de la tarea % tiene plantas marcadas: el registro debe indicar planta_id', NEW.tarea_id
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.planta_id IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM public.plantas pl WHERE pl.id = NEW.planta_id AND pl.lote_id = t.lote_id) THEN
      RAISE EXCEPTION 'La planta % no es del lote de la tarea %', NEW.planta_id, NEW.tarea_id
        USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (SELECT 1 FROM public.planificacion_plantas pp WHERE pp.planificacion_id = t.planificacion_id)
       AND NOT EXISTS (SELECT 1 FROM public.planificacion_plantas pp
                        WHERE pp.planificacion_id = t.planificacion_id AND pp.planta_id = NEW.planta_id) THEN
      RAISE EXCEPTION 'La planta % no está entre las plantas de la actividad', NEW.planta_id
        USING ERRCODE = 'check_violation';
    END IF;
    IF t.planificacion_id IS NULL AND t.planta_id IS NOT NULL AND t.planta_id <> NEW.planta_id THEN
      RAISE EXCEPTION 'La tarea % es de otra planta', NEW.tarea_id USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_registros_validar ON public.registros;
CREATE TRIGGER trg_registros_validar
  BEFORE INSERT OR UPDATE OF tarea_id, planta_id, usuario_id ON public.registros
  FOR EACH ROW EXECUTE FUNCTION public.registros_validar();
-- Los registros anteriores toman el estudiante de su tarea
UPDATE public.registros rg SET usuario_id = t.usuario_id
  FROM public.tareas t WHERE t.id = rg.tarea_id AND rg.usuario_id IS NULL;

-- Opciones de los campos de lista: [{"valor": "FLOR_ABIERTA", "etiqueta": "Flor abierta"}, …].
-- La app guarda el valor; el ERP muestra la etiqueta.
ALTER TABLE public.tipos_tarea_campos ADD COLUMN IF NOT EXISTS opciones jsonb;
DO $$ BEGIN
  ALTER TABLE public.tipos_tarea_campos
    ADD CONSTRAINT chk_tipos_tarea_campos_opciones CHECK (opciones IS NULL OR jsonb_typeof(opciones) = 'array');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

INSERT INTO public.tipos_tarea (nombre_tarea, descripcion, estado, consume_insumos, color, app_registro)
VALUES ('Madurez', 'Seguimiento de la maduracion de los frutos de cada planta', 'ACTIVO', false, '#C0CA33', 'PRODUCCION')
ON CONFLICT (nombre_tarea) DO NOTHING;

-- Etiquetas finales de Producción (las que no se listan quedan como en la versión 9)
INSERT INTO public.tipos_tarea_campos (tipo_tarea_id, campo, etiqueta, unidad, obligatorio, orden, opciones)
SELECT t.id, c.campo, c.etiqueta, c.unidad, c.obligatorio, c.orden, c.opciones::jsonb
  FROM (VALUES
    ('Preparacion del Suelo', 'decimal_1', 'Área trabajada',            'ha',  true,  1, NULL),
    ('Preparacion del Suelo', 'texto_1',   'Tipo de suelo',             NULL,  false, 2, NULL),
    ('Preparacion del Suelo', 'entero_1',  'Hoyos o surcos preparados', 'u',   false, 3, NULL),
    ('Siembra',               'entero_1',  'Plantas sembradas',         'u',   true,  1, NULL),
    ('Siembra',               'texto_1',   'Material sembrado',         NULL,  false, 2, NULL),
    ('Siembra',               'texto_2',   'Método de siembra',         NULL,  false, 3,
     '[{"valor":"MANUAL","etiqueta":"Manual"},{"valor":"MECANICA","etiqueta":"Mecánica"}]'),
    ('Riego',                 'decimal_1', 'Agua aplicada',             'L',   true,  1, NULL),
    ('Riego',                 'texto_1',   'Método de riego',           NULL,  true,  2,
     '[{"valor":"GOTEO","etiqueta":"Goteo"},{"valor":"ASPERSION","etiqueta":"Aspersión"},{"valor":"MANUAL","etiqueta":"Manual"},{"valor":"GRAVEDAD","etiqueta":"Gravedad"}]'),
    ('Riego',                 'entero_1',  'Duración',                  'min', false, 3, NULL),
    ('Fertilizacion',         'texto_1',   'Producto aplicado',         NULL,  true,  1, NULL),
    ('Fertilizacion',         'decimal_1', 'Cantidad aplicada',         'kg',  false, 2, NULL),
    ('Fertilizacion',         'texto_2',   'Método de aplicación',      NULL,  false, 3,
     '[{"valor":"AL_SUELO","etiqueta":"Al suelo"},{"valor":"FOLIAR","etiqueta":"Foliar"},{"valor":"FERTIRRIEGO","etiqueta":"Fertirriego"}]'),
    ('Floracion',             'entero_1',  'N.º de flores',             'u',   true,  1, NULL),
    ('Floracion',             'texto_1',   'Estado de la flor',         NULL,  true,  2,
     '[{"valor":"BOTON_FLORAL","etiqueta":"Botón floral"},{"valor":"FLOR_ABIERTA","etiqueta":"Flor abierta"},{"valor":"POLINIZADA","etiqueta":"Polinizada"},{"valor":"CAIDA","etiqueta":"Caída"}]'),
    ('Fructificacion',        'entero_1',  'Frutos cuajados',           'u',   true,  1, NULL),
    ('Fructificacion',        'entero_2',  'Frutos dañados',            'u',   false, 2, NULL),
    ('Fructificacion',        'decimal_2', 'Tamaño promedio del fruto', 'cm',  false, 3, NULL),
    ('Madurez',               'entero_1',  'Frutos maduros',            'u',   true,  1, NULL),
    ('Madurez',               'texto_1',   'Estado de madurez',         NULL,  true,  2,
     '[{"valor":"VERDE","etiqueta":"Verde"},{"valor":"SAZON","etiqueta":"Sazón"},{"valor":"MADURO","etiqueta":"Maduro"}]'),
    ('Madurez',               'decimal_2', 'Tamaño promedio del fruto', 'cm',  false, 3, NULL),
    ('Cosecha',               'entero_1',  'Frutos cosechados',         'u',   true,  1, NULL),
    ('Cosecha',               'decimal_1', 'Peso cosechado',            'kg',  true,  2, NULL),
    ('Cosecha',               'entero_2',  'Frutos descartados',        'u',   false, 3, NULL),
    ('Cosecha',               'texto_1',   'Estado de madurez',         NULL,  false, 4,
     '[{"valor":"VERDE","etiqueta":"Verde"},{"valor":"SAZON","etiqueta":"Sazón"},{"valor":"MADURO","etiqueta":"Maduro"}]'),
    ('Cosecha',               'texto_2',   'Calidad',                   NULL,  false, 5,
     '[{"valor":"BUENA","etiqueta":"Buena"},{"valor":"REGULAR","etiqueta":"Regular"},{"valor":"MALA","etiqueta":"Mala"}]')
  ) AS c(tipo, campo, etiqueta, unidad, obligatorio, orden, opciones)
  JOIN public.tipos_tarea t ON t.nombre_tarea = c.tipo
ON CONFLICT (tipo_tarea_id, campo) DO UPDATE
  SET etiqueta = EXCLUDED.etiqueta, unidad = EXCLUDED.unidad, obligatorio = EXCLUDED.obligatorio,
      orden = EXCLUDED.orden, opciones = EXCLUDED.opciones;
-- Con una fila por planta, «Flores por planta» sobra (es el N.º de flores de cada fila)
DELETE FROM public.tipos_tarea_campos c USING public.tipos_tarea t
 WHERE t.id = c.tipo_tarea_id AND t.nombre_tarea = 'Floracion' AND c.campo = 'entero_2';

-- fecha_1 = fecha de realización en todos los tipos de Producción (la pone la app)
INSERT INTO public.tipos_tarea_campos (tipo_tarea_id, campo, etiqueta, unidad, obligatorio, orden)
SELECT id, 'fecha_1', 'Fecha de realización', NULL, true, 0
  FROM public.tipos_tarea WHERE app_registro = 'PRODUCCION'
ON CONFLICT (tipo_tarea_id, campo) DO UPDATE
  SET etiqueta = EXCLUDED.etiqueta, obligatorio = true, orden = 0;

INSERT INTO public.rol_permisos (rol_id, permiso_id)
SELECT r.id, p.id FROM public.roles r, public.permisos p
 WHERE r.nombre_rol = 'ESTUDIANTE' AND p.codigo = 'PROD_TAREAS'
ON CONFLICT DO NOTHING;

-- =============================================================================
-- 16. Correcciones de registros (versión 12), según el mensaje de Jordan del 04/11:
--  · Al anular un registro, el ERP guarda el motivo en el registro (lo ve el
--    estudiante en mis-tareas) y devuelve la tarea a EN_PROCESO para corregirla
--    con una fila nueva (eso lo hace el backend, no la base).
--  · Un registro sin planta (todo el lote) solo vale si la actividad no marcó
--    plantas: lo controla registros_validar() (sección 15).
--  · «Plantas podadas» y «Plantas tratadas» dejan de ser obligatorias: con
--    plantas marcadas hay una fila por planta y el número siempre sería 1.
-- =============================================================================
ALTER TABLE public.registros ADD COLUMN IF NOT EXISTS motivo_anulacion text;
COMMENT ON COLUMN public.registros.motivo_anulacion IS
  'Por qué el docente anuló el registro (solo con estado ANULADO). Lo escribe el ERP.';
-- Los anulados antes de la v12 tienen el motivo solo en el texto de auditoria
UPDATE public.registros rg SET motivo_anulacion = a.motivo
  FROM (SELECT DISTINCT ON (registro_id) registro_id,
               substring(descripcion FROM 'Motivo: (.*)$') AS motivo
          FROM public.auditoria WHERE tabla_afectada = 'registros'
         ORDER BY registro_id, id DESC) a
 WHERE a.registro_id = rg.id AND rg.estado = 'ANULADO'
   AND rg.motivo_anulacion IS NULL AND a.motivo IS NOT NULL;
DO $$ BEGIN
  ALTER TABLE public.registros ADD CONSTRAINT chk_registros_motivo_anulacion
    CHECK (motivo_anulacion IS NULL OR estado = 'ANULADO');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

UPDATE public.tipos_tarea_campos c SET obligatorio = false
  FROM public.tipos_tarea t
 WHERE t.id = c.tipo_tarea_id AND c.campo = 'entero_1'
   AND t.nombre_tarea IN ('Poda', 'Control Fitosanitario');


-- =============================================================================
-- 17. Fotos de evidencia (versión 13), acordado con Producción (Jordan, 24/11) y
--     Sanidad (Ander). El archivo va en el disco del ERP
--     (backend-agronomia/uploads/evidencias/AAAA/MM/<uuid>.jpg + miniatura); la base
--     guarda solo la ficha. Las fotos entran SOLO por la API del ERP
--     (POST /agronomia/evidencias): las apps no escriben en esta tabla.
--  · Producción: la foto es de la TAREA (tarea_id). registro_id es opcional, para
--    cuando la foto muestra una planta concreta. El mínimo (tipos_tarea.fotos_minimas)
--    y el máximo (5) cuentan las fotos visibles de la tarea; una foto colgada de un
--    registro ANULADO deja de contar (queda como historial).
--  · Sanidad: la foto es de un EVENTO de fito_afectaciones (afectacion_evento_id);
--    mínimo y máximo por evento.
--  · El docente no aprueba foto por foto: valida el registro o el evento y puede
--    ocultar una foto con motivo (no se borra el archivo).
--  · Versión 14 (acuerdo con Jordan, 30/11): si la actividad de Producción marcó
--    plantas (planificacion_plantas), cada foto va con el registro de su planta
--    (registro_id obligatorio) y el máximo es 2 por planta, sin tope por tarea. El
--    mínimo sigue siendo por tarea (fotos_minimas). Para todo el lote y en Sanidad
--    sigue el máximo de 5 por tarea o por evento.
-- =============================================================================

-- Fotos mínimas por tarea (Producción) o por evento ligado a una tarea (Sanidad).
-- Los valores iniciales son EJEMPLOS que debe confirmar el tutor; se cargan solo la
-- primera vez, para no pisar lo que se cambie después.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'tipos_tarea' AND column_name = 'fotos_minimas') THEN
    ALTER TABLE public.tipos_tarea ADD COLUMN fotos_minimas smallint NOT NULL DEFAULT 0;
    UPDATE public.tipos_tarea SET fotos_minimas = 1
     WHERE nombre_tarea IN ('Cosecha', 'Poda', 'Control Fitosanitario', 'Embolsado de Frutos',
                            'Inspeccion Fitosanitaria', 'Tratamiento Fitosanitario');
  END IF;
END $$;
DO $$ BEGIN
  ALTER TABLE public.tipos_tarea ADD CONSTRAINT chk_tipos_tarea_fotos_minimas CHECK (fotos_minimas BETWEEN 0 AND 5);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
COMMENT ON COLUMN public.tipos_tarea.fotos_minimas IS
  'Fotos visibles que exige el ERP para finalizar cada tarea de este tipo (Producción) o en cada evento de Sanidad ligado a una tarea de este tipo. 0 = opcionales. Máximo: 5 por tarea o evento, o 2 por planta si la actividad marcó plantas (v14).';

CREATE TABLE IF NOT EXISTS public.evidencias_foto (
  id                   serial PRIMARY KEY,
  uuid                 uuid         NOT NULL,
  tarea_id             integer      REFERENCES public.tareas(id),
  registro_id          integer      REFERENCES public.registros(id),
  afectacion_evento_id integer,     -- FK a fito_afectaciones(id) si esa tabla existe (abajo)
  usuario_id           integer      NOT NULL REFERENCES public.usuarios(id),
  ruta                 varchar(200) NOT NULL,
  ruta_miniatura       varchar(200) NOT NULL,
  mime                 varchar(20)  NOT NULL DEFAULT 'image/jpeg',
  tamano_bytes         integer      NOT NULL,
  ancho                integer      NOT NULL,
  alto                 integer      NOT NULL,
  sha256               char(64)     NOT NULL,
  tomada_en            timestamptz,
  latitud              numeric(9,6),
  longitud             numeric(9,6),
  subida_en            timestamptz  NOT NULL DEFAULT now(),
  oculta               boolean      NOT NULL DEFAULT false,
  motivo_ocultar       text,
  oculta_por           integer      REFERENCES public.usuarios(id),
  CONSTRAINT uq_evidencias_foto_uuid UNIQUE (uuid),
  CONSTRAINT uq_evidencias_foto_ruta UNIQUE (ruta),
  -- De una tarea (Producción) o de un evento de Sanidad: exactamente uno
  CONSTRAINT chk_evidencias_destino  CHECK (num_nonnulls(tarea_id, afectacion_evento_id) = 1),
  CONSTRAINT chk_evidencias_registro CHECK (registro_id IS NULL OR tarea_id IS NOT NULL),
  CONSTRAINT chk_evidencias_mime     CHECK (mime = 'image/jpeg'),
  CONSTRAINT chk_evidencias_tamano   CHECK (tamano_bytes BETWEEN 1 AND 5242880),
  CONSTRAINT chk_evidencias_medidas  CHECK (ancho BETWEEN 1 AND 1600 AND alto BETWEEN 1 AND 1600),
  CONSTRAINT chk_evidencias_sha256   CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT chk_evidencias_rutas    CHECK (ruta ~ '^evidencias/[0-9]{4}/[0-9]{2}/[0-9a-f-]{36}\.jpg$'
                                        AND ruta_miniatura ~ '^evidencias/[0-9]{4}/[0-9]{2}/[0-9a-f-]{36}_min\.jpg$'),
  CONSTRAINT chk_evidencias_ubicacion CHECK (num_nonnulls(latitud, longitud) IN (0, 2)
                                        AND (latitud IS NULL OR latitud BETWEEN -90 AND 90)
                                        AND (longitud IS NULL OR longitud BETWEEN -180 AND 180)),
  CONSTRAINT chk_evidencias_oculta   CHECK ((oculta AND motivo_ocultar IS NOT NULL AND oculta_por IS NOT NULL)
                                        OR (NOT oculta AND motivo_ocultar IS NULL AND oculta_por IS NULL))
);
COMMENT ON TABLE public.evidencias_foto IS
  'Fotos de evidencia (v13). El archivo está en uploads/ del ERP; aquí solo la ficha. Se escribe solo por la API del ERP.';
COMMENT ON COLUMN public.evidencias_foto.uuid IS 'Lo genera la app al tomar la foto: si reenvía la misma, no se duplica.';
COMMENT ON COLUMN public.evidencias_foto.tarea_id IS 'Tarea de la foto (cuenta para su mínimo; el máximo es por tarea o, si la actividad marcó plantas, por planta).';
COMMENT ON COLUMN public.evidencias_foto.registro_id IS 'Registro (planta) que muestra la foto; debe ser de la misma tarea. Obligatorio si la actividad marcó plantas (v14).';
COMMENT ON COLUMN public.evidencias_foto.afectacion_evento_id IS 'Evento de fito_afectaciones (Sanidad): el id del evento, no el de la afectación.';
COMMENT ON COLUMN public.evidencias_foto.usuario_id IS 'Quién la subió (sale del token).';
COMMENT ON COLUMN public.evidencias_foto.ruta IS 'Archivo relativo a uploads/ (evidencias/AAAA/MM/<uuid>.jpg).';
COMMENT ON COLUMN public.evidencias_foto.tomada_en IS 'Hora de la cámara, la manda la app.';
COMMENT ON COLUMN public.evidencias_foto.oculta IS 'El docente la ocultó (no cuenta para el mínimo ni el máximo).';

CREATE INDEX IF NOT EXISTS idx_evidencias_tarea      ON public.evidencias_foto (tarea_id);
CREATE INDEX IF NOT EXISTS idx_evidencias_registro   ON public.evidencias_foto (registro_id);
CREATE INDEX IF NOT EXISTS idx_evidencias_evento     ON public.evidencias_foto (afectacion_evento_id);
CREATE INDEX IF NOT EXISTS idx_evidencias_usuario    ON public.evidencias_foto (usuario_id);
CREATE INDEX IF NOT EXISTS idx_evidencias_oculta_por ON public.evidencias_foto (oculta_por);

-- La FK a la tabla de Sanidad solo si ya existe (la crea el contrato de la v10).
DO $$ BEGIN
  IF to_regclass('public.fito_afectaciones') IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM pg_constraint WHERE conname = 'fk_evidencias_evento'
                                     AND conrelid = 'public.evidencias_foto'::regclass) THEN
    ALTER TABLE public.evidencias_foto ADD CONSTRAINT fk_evidencias_evento
      FOREIGN KEY (afectacion_evento_id) REFERENCES public.fito_afectaciones(id);
  END IF;
END $$;

-- Fotos que cuentan para una tarea: visibles y que no son de un registro anulado.
CREATE OR REPLACE FUNCTION public.fotos_visibles_tarea(p_tarea integer)
RETURNS integer LANGUAGE sql STABLE AS $$
  SELECT count(*)::int
    FROM public.evidencias_foto f
    LEFT JOIN public.registros r ON r.id = f.registro_id
   WHERE f.tarea_id = p_tarea AND NOT f.oculta
     AND (r.id IS NULL OR r.estado::text <> 'ANULADO')
$$;

-- ¿Las fotos de la tarea se cuentan por planta? (v14) Sí, si es de Producción y su
-- actividad marcó plantas. Entonces cada foto lleva su registro y hay máximo 2 por planta.
CREATE OR REPLACE FUNCTION public.fotos_por_planta_tarea(p_tarea integer)
RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.tareas t
      JOIN public.tipos_tarea tt ON tt.id = t.tipo_tarea_id
      JOIN public.planificacion_plantas pp ON pp.planificacion_id = t.planificacion_id
     WHERE t.id = p_tarea AND tt.app_registro = 'PRODUCCION')
$$;

-- Reglas de la foto: registro de la misma tarea, nada anulado ni cancelado, solo la sube
-- el dueño (el estudiante de la tarea o quien registró el evento) y máximo de visibles:
-- 2 por planta si la actividad marcó plantas (v14); si no, 5 por tarea o por evento.
CREATE OR REPLACE FUNCTION public.evidencias_validar()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  r_tarea   integer;
  r_estado  text;
  t_usuario integer;
  t_estado  text;
  e_usuario integer;
  e_estado  text;
  visibles  integer;
  r_planta  integer;
  por_planta boolean := false;
  cambia_destino boolean;
BEGIN
  cambia_destino := TG_OP = 'INSERT'
    OR NEW.tarea_id IS DISTINCT FROM OLD.tarea_id
    OR NEW.registro_id IS DISTINCT FROM OLD.registro_id
    OR NEW.afectacion_evento_id IS DISTINCT FROM OLD.afectacion_evento_id;

  IF NEW.registro_id IS NOT NULL THEN
    SELECT tarea_id, estado::text, planta_id INTO r_tarea, r_estado, r_planta
      FROM public.registros WHERE id = NEW.registro_id;
    IF FOUND THEN
      IF NEW.tarea_id IS NULL THEN
        NEW.tarea_id := r_tarea;  -- basta con mandar el registro
      ELSIF NEW.tarea_id <> r_tarea THEN
        RAISE EXCEPTION 'El registro % no es de la tarea %', NEW.registro_id, NEW.tarea_id
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
  END IF;

  IF cambia_destino THEN
    IF r_estado = 'ANULADO' THEN
      RAISE EXCEPTION 'El registro % está anulado: la foto va con el registro nuevo', NEW.registro_id
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.tarea_id IS NOT NULL THEN
      -- FOR UPDATE: dos subidas a la vez no pasan juntas el máximo
      SELECT usuario_id, estado::text INTO t_usuario, t_estado
        FROM public.tareas WHERE id = NEW.tarea_id FOR UPDATE;
      IF FOUND THEN
        IF t_estado = 'CANCELADA' THEN
          RAISE EXCEPTION 'La tarea % está cancelada', NEW.tarea_id USING ERRCODE = 'check_violation';
        END IF;
        IF NEW.usuario_id <> t_usuario THEN
          RAISE EXCEPTION 'Solo el estudiante de la tarea % puede subir sus fotos', NEW.tarea_id
            USING ERRCODE = 'check_violation';
        END IF;
      END IF;
      IF NEW.registro_id IS NULL AND public.fotos_por_planta_tarea(NEW.tarea_id) THEN
        RAISE EXCEPTION 'La actividad marcó plantas: la foto va con el registro de su planta (registro_id o registro_uuid)'
          USING ERRCODE = 'check_violation';
      END IF;
    ELSIF NEW.afectacion_evento_id IS NOT NULL THEN
      IF to_regclass('public.fito_afectaciones') IS NULL THEN
        RAISE EXCEPTION 'No existe la tabla fito_afectaciones (Sanidad)' USING ERRCODE = 'check_violation';
      END IF;
      EXECUTE 'SELECT registrado_por, estado::text FROM public.fito_afectaciones WHERE id = $1 FOR UPDATE'
         INTO e_usuario, e_estado USING NEW.afectacion_evento_id;
      IF e_estado = 'ANULADO' THEN
        RAISE EXCEPTION 'El evento % está anulado', NEW.afectacion_evento_id USING ERRCODE = 'check_violation';
      END IF;
      IF e_usuario IS NOT NULL AND NEW.usuario_id <> e_usuario THEN
        RAISE EXCEPTION 'Solo quien registró el evento % puede subir sus fotos', NEW.afectacion_evento_id
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
  END IF;

  -- Máximo de visibles (sin contar las de registros anulados): 2 por planta si la
  -- actividad marcó plantas (v14); si no, 5 por tarea o por evento.
  IF NOT NEW.oculta AND (cambia_destino OR OLD.oculta) THEN
    IF NEW.tarea_id IS NOT NULL AND NEW.registro_id IS NOT NULL THEN
      por_planta := public.fotos_por_planta_tarea(NEW.tarea_id);
    END IF;
    IF por_planta THEN
      SELECT count(*) INTO visibles
        FROM public.evidencias_foto f JOIN public.registros r ON r.id = f.registro_id
       WHERE f.tarea_id = NEW.tarea_id AND NOT f.oculta AND f.id IS DISTINCT FROM NEW.id
         AND r.estado::text <> 'ANULADO'
         AND (r.id = NEW.registro_id OR (r_planta IS NOT NULL AND r.planta_id = r_planta));
      IF visibles >= 2 THEN
        RAISE EXCEPTION 'Esa planta ya tiene 2 fotos visibles (máximo por planta)' USING ERRCODE = 'check_violation';
      END IF;
    ELSIF NEW.tarea_id IS NOT NULL THEN
      SELECT count(*) INTO visibles
        FROM public.evidencias_foto f LEFT JOIN public.registros r ON r.id = f.registro_id
       WHERE f.tarea_id = NEW.tarea_id AND NOT f.oculta AND f.id IS DISTINCT FROM NEW.id
         AND (r.id IS NULL OR r.estado::text <> 'ANULADO');
    ELSE
      SELECT count(*) INTO visibles FROM public.evidencias_foto f
       WHERE f.afectacion_evento_id = NEW.afectacion_evento_id AND NOT f.oculta AND f.id IS DISTINCT FROM NEW.id;
    END IF;
    IF NOT por_planta AND visibles >= 5 THEN
      RAISE EXCEPTION 'Ya hay 5 fotos visibles (máximo)' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_evidencias_validar ON public.evidencias_foto;
CREATE TRIGGER trg_evidencias_validar
  BEFORE INSERT OR UPDATE ON public.evidencias_foto
  FOR EACH ROW EXECUTE FUNCTION public.evidencias_validar();

-- Fotos que tiene y que le faltan a cada tarea de Producción (para Resultados y las apps).
CREATE OR REPLACE VIEW public.v_tareas_evidencia AS
SELECT t.id AS tarea_id,
       t.tipo_tarea_id,
       tt.fotos_minimas,
       f.visibles AS fotos_visibles,
       greatest(tt.fotos_minimas - f.visibles, 0) AS fotos_faltantes,
       public.fotos_por_planta_tarea(t.id) AS fotos_por_planta
  FROM public.tareas t
  JOIN public.tipos_tarea tt ON tt.id = t.tipo_tarea_id
 CROSS JOIN LATERAL (SELECT public.fotos_visibles_tarea(t.id) AS visibles) f
 WHERE tt.app_registro = 'PRODUCCION';
COMMENT ON VIEW public.v_tareas_evidencia IS
  'Fotos visibles y faltantes de cada tarea de Producción (v13). fotos_por_planta (v14): la actividad marcó plantas y el máximo es 2 por planta. Las de Sanidad se cuentan por evento.';

COMMIT;
