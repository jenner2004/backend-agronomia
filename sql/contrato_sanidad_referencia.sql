-- =============================================================================
-- Contrato de las tablas de Sanidad (módulo de Abad), acordado el 26/10/2026.
--
-- LO EJECUTA SANIDAD (Abad), NO EL ERP. Está aquí como referencia exacta de lo
-- que el ERP (García) lee, y para probar el ERP sobre una copia de la base.
-- Requiere gestion_agronomica.sql versión 10 o superior (plantas, lotes,
-- insumos y tareas ya existen y son del ERP).
--
-- Lo que el ERP necesita y no puede cambiar sin avisar:
--   · fito_catalogo: id, tipo, nombre_comun (las demás columnas son libres).
--   · fito_afectaciones: todas las columnas de abajo con estos nombres y valores.
--   · v_fito_afectaciones_estado: la vista tal cual (el ERP lee de aquí).
--
-- Idempotente y en una sola transacción.
-- =============================================================================
BEGIN;

-- Catálogo de plagas, enfermedades y tratamientos (de Sanidad).
-- Cambio acordado: producto_id (postcosecha) → insumo_id (insumos del ERP).
CREATE TABLE IF NOT EXISTS public.fito_catalogo (
  id                      serial PRIMARY KEY,
  tipo                    varchar(12)  NOT NULL CHECK (tipo IN ('ENFERMEDAD', 'PLAGA', 'TRATAMIENTO')),
  codigo                  varchar(100) NOT NULL,
  nombre_comun            varchar(200) NOT NULL,
  nombre_cientifico       varchar(255),
  clasificacion           varchar(255),
  nivel_importancia       varchar(50),
  descripcion             text,
  sintomas                text[] NOT NULL DEFAULT '{}',
  organos_afectados       text[] NOT NULL DEFAULT '{}',
  condiciones_favorables  text[] NOT NULL DEFAULT '{}',
  ingrediente_activo      varchar(200),
  dosis                   varchar(200),
  modo_uso                text,
  insumo_id               integer REFERENCES public.insumos(id),   -- solo en TRATAMIENTO
  relacionados            integer[] NOT NULL DEFAULT '{}',
  imagen_url              text,
  estado                  varchar(10) NOT NULL DEFAULT 'ACTIVO' CHECK (estado IN ('ACTIVO', 'INACTIVO')),
  CONSTRAINT uq_fito_tipo_codigo UNIQUE (tipo, codigo)
);
CREATE INDEX IF NOT EXISTS idx_fito_tipo_estado ON public.fito_catalogo (tipo, estado);
CREATE INDEX IF NOT EXISTS idx_fito_catalogo_insumo ON public.fito_catalogo (insumo_id);

-- Bitácora de eventos de cada afectación. Una afectación = su fila DETECCION;
-- los tratamientos y seguimientos apuntan a ella con afectacion_id.
CREATE TABLE IF NOT EXISTS public.fito_afectaciones (
  id              serial PRIMARY KEY,
  tipo_evento     varchar(12) NOT NULL CHECK (tipo_evento IN ('DETECCION', 'TRATAMIENTO', 'SEGUIMIENTO')),
  afectacion_id   integer REFERENCES public.fito_afectaciones(id),   -- NULL solo en DETECCION
  planta_id       integer NOT NULL,
  lote_id         integer NOT NULL,                                  -- el de la planta (lo garantiza la FK)
  catalogo_id     integer REFERENCES public.fito_catalogo(id),       -- obligatorio en DETECCION
  severidad       varchar(10) CHECK (severidad IN ('LEVE', 'MODERADA', 'SEVERA')),
  fecha           timestamptz NOT NULL DEFAULT now(),                -- cuándo ocurrió en campo
  tarea_id        integer REFERENCES public.tareas(id),              -- la tarea del ERP en que se hizo
  insumo_id       integer REFERENCES public.insumos(id),             -- solo en TRATAMIENTO
  dosis           numeric(10,2) CHECK (dosis IS NULL OR dosis > 0),
  dosis_unidad    varchar(20),
  resultado       varchar(12) CHECK (resultado IN ('MEJORO', 'SIN_CAMBIOS', 'EMPEORO', 'CONTROLADA', 'DESCARTADA')),
  observacion     text,
  registrado_por  integer NOT NULL REFERENCES public.usuarios(id),
  estado          varchar(10) NOT NULL DEFAULT 'REGISTRADO' CHECK (estado IN ('REGISTRADO', 'VALIDADO', 'ANULADO')),
  creado_en       timestamptz NOT NULL DEFAULT now(),                -- cuándo llegó al servidor
  CONSTRAINT fk_fito_planta_del_lote FOREIGN KEY (planta_id, lote_id) REFERENCES public.plantas (id, lote_id),
  CONSTRAINT chk_fito_evento CHECK (
    (tipo_evento = 'DETECCION'   AND afectacion_id IS NULL AND catalogo_id IS NOT NULL AND severidad IS NOT NULL
                                 AND resultado IS NULL AND insumo_id IS NULL)
 OR (tipo_evento = 'TRATAMIENTO' AND afectacion_id IS NOT NULL AND resultado IS NULL)
 OR (tipo_evento = 'SEGUIMIENTO' AND afectacion_id IS NOT NULL AND resultado IS NOT NULL AND insumo_id IS NULL)),
  CONSTRAINT chk_fito_dosis CHECK (dosis IS NULL OR insumo_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_fito_afect_afectacion ON public.fito_afectaciones (afectacion_id);
CREATE INDEX IF NOT EXISTS idx_fito_afect_planta     ON public.fito_afectaciones (planta_id);
CREATE INDEX IF NOT EXISTS idx_fito_afect_lote       ON public.fito_afectaciones (lote_id);
CREATE INDEX IF NOT EXISTS idx_fito_afect_tarea      ON public.fito_afectaciones (tarea_id);
CREATE INDEX IF NOT EXISTS idx_fito_afect_catalogo   ON public.fito_afectaciones (catalogo_id);
CREATE INDEX IF NOT EXISTS idx_fito_afect_insumo     ON public.fito_afectaciones (insumo_id);
CREATE INDEX IF NOT EXISTS idx_fito_afect_usuario    ON public.fito_afectaciones (registrado_por);

-- Reglas que no caben en un CHECK: el evento sigue a una detección válida de la
-- misma planta, el catálogo es del tipo correcto y la tarea es del mismo lote.
-- Un SEGUIMIENTO puede cerrar la afectación sin tratamiento previo (falsa alarma
-- = DESCARTADA, o se controló sola = CONTROLADA).
CREATE OR REPLACE FUNCTION public.fito_afectaciones_validar() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE d record; tipo_cat varchar; lote_tarea integer;
BEGIN
  IF NEW.tipo_evento <> 'DETECCION' THEN
    SELECT tipo_evento, planta_id, estado INTO d FROM public.fito_afectaciones WHERE id = NEW.afectacion_id;
    IF d.tipo_evento IS DISTINCT FROM 'DETECCION' THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation', CONSTRAINT = 'chk_fito_sigue_deteccion',
        MESSAGE = 'afectacion_id debe apuntar a una DETECCION';
    END IF;
    IF d.planta_id <> NEW.planta_id THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation', CONSTRAINT = 'chk_fito_misma_planta',
        MESSAGE = 'El evento debe ser de la misma planta que la detección';
    END IF;
    IF d.estado = 'ANULADO' AND NEW.estado <> 'ANULADO' THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation', CONSTRAINT = 'chk_fito_deteccion_anulada',
        MESSAGE = 'La detección está anulada';
    END IF;
  END IF;
  IF NEW.catalogo_id IS NOT NULL THEN
    SELECT tipo INTO tipo_cat FROM public.fito_catalogo WHERE id = NEW.catalogo_id;
    IF (NEW.tipo_evento = 'DETECCION' AND tipo_cat NOT IN ('ENFERMEDAD', 'PLAGA'))
       OR (NEW.tipo_evento = 'TRATAMIENTO' AND tipo_cat <> 'TRATAMIENTO') THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation', CONSTRAINT = 'chk_fito_tipo_catalogo',
        MESSAGE = 'La ficha del catálogo no corresponde al tipo de evento';
    END IF;
  END IF;
  IF NEW.tarea_id IS NOT NULL THEN
    SELECT lote_id INTO lote_tarea FROM public.tareas WHERE id = NEW.tarea_id;
    IF lote_tarea <> NEW.lote_id THEN
      RAISE EXCEPTION USING ERRCODE = 'check_violation', CONSTRAINT = 'chk_fito_tarea_del_lote',
        MESSAGE = 'La tarea es de otro lote';
    END IF;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_fito_afectaciones_validar ON public.fito_afectaciones;
CREATE TRIGGER trg_fito_afectaciones_validar
  BEFORE INSERT OR UPDATE ON public.fito_afectaciones
  FOR EACH ROW EXECUTE FUNCTION public.fito_afectaciones_validar();

-- Estado de cada afectación (una fila por DETECCION), calculado con su último
-- evento no anulado. ES LO QUE LEE EL ERP.
--   ABIERTA        = solo la detección.
--   EN_SEGUIMIENTO = tiene tratamientos o seguimientos y no está resuelta.
--   RESUELTA       = el último evento es un SEGUIMIENTO con CONTROLADA o DESCARTADA.
--   ANULADA        = la detección fue anulada.
CREATE OR REPLACE VIEW public.v_fito_afectaciones_estado AS
WITH ev AS (
  SELECT e.*, row_number() OVER (PARTITION BY e.afectacion_id ORDER BY e.fecha DESC, e.id DESC) AS n
    FROM public.fito_afectaciones e
   WHERE e.tipo_evento <> 'DETECCION' AND e.estado <> 'ANULADO'
)
SELECT d.id AS afectacion_id, d.planta_id, d.lote_id, d.catalogo_id,
       d.tarea_id,                                   -- la inspección del ERP que la detectó
       d.fecha AS fecha_deteccion,
       d.severidad AS severidad_inicial,
       coalesce((SELECT s.severidad FROM ev s
                  WHERE s.afectacion_id = d.id AND s.severidad IS NOT NULL
                  ORDER BY s.fecha DESC, s.id DESC LIMIT 1), d.severidad) AS severidad,
       d.observacion, d.registrado_por,
       d.estado AS estado_registro,                  -- REGISTRADO / VALIDADO / ANULADO
       (SELECT count(*) FROM ev t WHERE t.afectacion_id = d.id AND t.tipo_evento = 'TRATAMIENTO')::int AS tratamientos,
       coalesce(u.fecha, d.fecha) AS fecha_ultimo_evento,
       coalesce(u.tipo_evento, 'DETECCION') AS ultimo_evento,
       u.resultado AS ultimo_resultado,
       CASE WHEN d.estado = 'ANULADO' THEN 'ANULADA'
            WHEN u.tipo_evento = 'SEGUIMIENTO' AND u.resultado IN ('CONTROLADA', 'DESCARTADA') THEN 'RESUELTA'
            WHEN u.id IS NOT NULL THEN 'EN_SEGUIMIENTO'
            ELSE 'ABIERTA' END AS estado_afectacion,
       CASE WHEN d.estado <> 'ANULADO' AND u.tipo_evento = 'SEGUIMIENTO'
                 AND u.resultado IN ('CONTROLADA', 'DESCARTADA') THEN u.fecha END AS fecha_resolucion
  FROM public.fito_afectaciones d
  LEFT JOIN ev u ON u.afectacion_id = d.id AND u.n = 1
 WHERE d.tipo_evento = 'DETECCION';

COMMIT;
