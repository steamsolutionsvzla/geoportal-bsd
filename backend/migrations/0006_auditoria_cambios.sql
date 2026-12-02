-- =====================================================================
-- 0006_auditoria_cambios.sql
-- Esquema de auditoría de cambios sobre las tablas gis_*.
--
-- Crea el schema, la tabla y la función de trigger. NO activa los triggers:
-- la ACTIVACIÓN se hace desde Odoo ("Instalar triggers en PostGIS") cuando
-- se defina la atribución de usuarios (hoy QGIS usa un rol compartido
-- qgis_editor). Así el esquema queda versionado sin auditar todavía.
-- Idempotente.
-- =====================================================================
CREATE SCHEMA IF NOT EXISTS auditoria;

CREATE TABLE IF NOT EXISTS auditoria.cambios (
    id            BIGSERIAL PRIMARY KEY,
    esquema       TEXT        NOT NULL,
    tabla         TEXT        NOT NULL,
    operacion     TEXT        NOT NULL,   -- INSERT / UPDATE / DELETE
    usuario       TEXT,                   -- current_user de la sesión
    fecha         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    datos_antes   JSONB,
    datos_despues JSONB
);

CREATE INDEX IF NOT EXISTS auditoria_cambios_fecha_idx
    ON auditoria.cambios (fecha DESC);
CREATE INDEX IF NOT EXISTS auditoria_cambios_tabla_idx
    ON auditoria.cambios (esquema, tabla);

-- Serializa la geometría como GeoJSON legible dentro del payload.
CREATE OR REPLACE FUNCTION auditoria.geometry_to_jsonb(g geometry)
RETURNS jsonb LANGUAGE sql STABLE AS $$
    SELECT CASE WHEN g IS NULL THEN NULL ELSE to_jsonb(ST_AsGeoJSON(g)) END
$$;

-- Cast opcional geometry -> jsonb (si no se puede crear, la geometría queda
-- como WKB de texto y el trigger sigue funcionando).
DO $$
BEGIN
    BEGIN
        DROP CAST IF EXISTS (geometry AS jsonb);
        CREATE CAST (geometry AS jsonb)
            WITH FUNCTION auditoria.geometry_to_jsonb(geometry) AS IMPLICIT;
    EXCEPTION WHEN OTHERS THEN
        NULL;
    END;
END $$;

CREATE OR REPLACE FUNCTION auditoria.fn_audit_cambios()
RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
    IF TG_OP = 'INSERT' THEN
        INSERT INTO auditoria.cambios
            (esquema, tabla, operacion, usuario, datos_despues)
        VALUES (TG_TABLE_SCHEMA, TG_TABLE_NAME, 'INSERT', current_user,
                to_jsonb(NEW));
        RETURN NEW;
    ELSIF TG_OP = 'UPDATE' THEN
        INSERT INTO auditoria.cambios
            (esquema, tabla, operacion, usuario, datos_antes, datos_despues)
        VALUES (TG_TABLE_SCHEMA, TG_TABLE_NAME, 'UPDATE', current_user,
                to_jsonb(OLD), to_jsonb(NEW));
        RETURN NEW;
    ELSE
        INSERT INTO auditoria.cambios
            (esquema, tabla, operacion, usuario, datos_antes)
        VALUES (TG_TABLE_SCHEMA, TG_TABLE_NAME, 'DELETE', current_user,
                to_jsonb(OLD));
        RETURN OLD;
    END IF;
END;
$fn$;

-- NOTA: los triggers por tabla (trg_audit_cambios) se instalan aparte, con
-- el botón "Instalar triggers" de Odoo, para no auditar hasta que se defina
-- la identidad de los usuarios de QGIS.
