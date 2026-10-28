-- =============================================================================
-- Correcciones a las tablas de Monitoreo ambiental (Pallaroso), revisión del 26/10.
-- Las tablas son de Pallaroso: este script solo corrige su estructura; los datos
-- siguen siendo suyos. Sus migraciones o entidades deben quedar igual que aquí
-- (si usa TypeORM con synchronize, la columna volvería a timestamp sin zona).
-- Idempotente y en una sola transacción.
--
-- 1. lecturas.fecha_registro pasa a timestamptz NOT NULL DEFAULT now(): con
--    «timestamp» sin zona, una hora enviada en UTC por el ESP32 o el backend
--    quedaba corrida 5 horas sin que nadie lo notara. Las lecturas que ya
--    existían se interpretan en hora de Ecuador (la base corre en UTC-5).
-- 2. Índice (sensor_id, fecha_registro DESC): «última lectura» y «lecturas de
--    hoy» de un sensor ya no recorren toda la tabla.
-- 3. No se puede repetir la misma lectura (sensor + momento): un reenvío por
--    corte de red ya no duplica datos. El backend debe tratar el error 23505
--    como «ya estaba guardada».
-- 4. sensores: umbral mínimo menor que el máximo.
-- 5. dispositivos.activo NOT NULL.
--
-- NO resuelto aquí (lo decide Pallaroso): los 5 dispositivos ESP32-01..05 siguen
-- ligados a los lotes de prueba L001–L005, que están INACTIVOS desde el 26/10.
-- Hay que moverlos a los lotes reales, por ejemplo:
--   UPDATE public.dispositivos SET lote_id = <id del lote> WHERE nombre = 'ESP32-01';
-- =============================================================================
BEGIN;

DO $$ BEGIN
  IF (SELECT data_type FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'lecturas' AND column_name = 'fecha_registro')
     = 'timestamp without time zone' THEN
    ALTER TABLE public.lecturas
      ALTER COLUMN fecha_registro TYPE timestamptz USING fecha_registro AT TIME ZONE 'America/Guayaquil';
  END IF;
END $$;
UPDATE public.lecturas SET fecha_registro = now() WHERE fecha_registro IS NULL;
ALTER TABLE public.lecturas
  ALTER COLUMN fecha_registro SET DEFAULT now(),
  ALTER COLUMN fecha_registro SET NOT NULL;

CREATE INDEX IF NOT EXISTS idx_lecturas_sensor_fecha ON public.lecturas (sensor_id, fecha_registro DESC);

DO $$ BEGIN
  ALTER TABLE public.lecturas ADD CONSTRAINT uq_lecturas_sensor_fecha UNIQUE (sensor_id, fecha_registro);
EXCEPTION WHEN duplicate_object OR duplicate_table THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE public.sensores
    ADD CONSTRAINT chk_sensores_umbrales CHECK (umbral_min IS NULL OR umbral_max IS NULL OR umbral_min < umbral_max);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

UPDATE public.dispositivos SET activo = true WHERE activo IS NULL;
ALTER TABLE public.dispositivos ALTER COLUMN activo SET NOT NULL;

COMMIT;
