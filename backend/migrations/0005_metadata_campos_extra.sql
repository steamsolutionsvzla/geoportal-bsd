-- =====================================================================
-- 0005_metadata_campos_extra.sql
-- Columnas que la ingesta de Odoo usaba y que el baseline no creaba
-- (se añadían en runtime con ALTER ... IF NOT EXISTS). Se versionan aquí
-- para que una BD nueva desde migraciones quede completa.
-- =====================================================================
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.tables
        WHERE table_schema = 'metadatos' AND table_name = 'metadata_capa'
    ) THEN
        ALTER TABLE metadatos.metadata_capa
            ADD COLUMN IF NOT EXISTS superficie_km2  double precision,
            ADD COLUMN IF NOT EXISTS fecha_creado    date,
            ADD COLUMN IF NOT EXISTS fecha_publicado date,
            ADD COLUMN IF NOT EXISTS fecha_revisado  date,
            ADD COLUMN IF NOT EXISTS fecha_suprimido date;
    END IF;
END $$;
