"""Inyecta metadatos genéricos a todas las capas de GeoServer/PostGIS.

- Recorre las capas publicadas en GeoServer.
- Para cada capa sin metadatos, crea su ficha en `metadatos.metadata_capa`
  con los valores institucionales genéricos (los mismos que ya usa el BSD).
- Normaliza el CRS a REGVEN (EPSG:4189) en todas las fichas.
- Para las fichas existentes, rellena solo los campos genéricos vacíos
  (no sobrescribe títulos, resúmenes ni datos curados) y asegura contacto,
  palabras clave y estructura de campos.
- Con ``--force-summary`` sobrescribe el resumen de todas las capas con el
  texto genérico (útil mientras no haya validación externa).
- Es idempotente: se puede ejecutar varias veces sin duplicar datos.

Uso (dentro del contenedor del backend, con el .env cargado):
    python scripts/inyectar_metadatos_genericos.py
    python scripts/inyectar_metadatos_genericos.py --force-summary

En producción:
    docker compose exec -T backend python scripts/inyectar_metadatos_genericos.py
"""
import argparse
import asyncio
import json
import os
import re
import sys
import unicodedata
from datetime import datetime

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import asyncpg  # noqa: E402

from app.config import settings  # noqa: E402
from app.services.geoserver_service import GeoServerService  # noqa: E402

ABSTRACT = (
    "Datos heredados. Los metadatos de esta capa fueron generados "
    "automáticamente a partir de la información contenida en el propio "
    "conjunto de datos (atributos, sistema de referencia y extensión). "
    "No cuentan con validación externa."
)
FEES = "Sin costo"
LICENSES = (
    "Prohibida su reproducción, distribución o comercialización fuera de "
    "los canales institucionales autorizados."
)
RIGHTS = "© Banco Soberano de Datos de Hidrocarburo y Gas"
RESTRICTIONS = (
    "Acceso restringido únicamente al personal autorizado del Banco "
    "Soberano de Datos de Hidrocarburo y Gas."
)
CATEGORIES = ["Información geocientífica", "Petróleo"]
KEYWORDS_BASE = ["Petróleo"]
CONTACT = {
    "nombre": "Unidad de Plataforma Geotecnológica",
    "rol": "custodian",
    "organizacion": "Banco Soberano de Datos de Hidrocarburo y Gas",
    "posicion": "Unidad de Plataforma Geotecnológica",
    "tipo": "postal",
}

IGNORED_FIELDS = {
    "id", "fid", "gid", "objectid", "geoid", "geom", "geometry",
    "the_geom", "shape", "created_at", "updated_at",
}


def _crs_name(epsg):
    if epsg == 4189:
        return "REGVEN"
    if epsg == 4326:
        return "WGS 84"
    return f"EPSG:{epsg}" if epsg else None


def _keywords(native: str, fields: list[str]) -> list[str]:
    keys = list(KEYWORDS_BASE)
    seen = {k.lower() for k in keys}
    tokens = str(native or "").replace("-", " ").replace("_", " ").split()
    for token in tokens + list(fields or []):
        token = str(token or "").strip().lower()
        if len(token) <= 2 or token in IGNORED_FIELDS or token in seen:
            continue
        keys.append(token)
        seen.add(token)
    return keys


def _normalize(text: str) -> str:
    text = unicodedata.normalize("NFKD", str(text or ""))
    text = text.encode("ascii", "ignore").decode("ascii").lower()
    return re.sub(r"[^a-z0-9]+", "_", text).strip("_")


async def _resolve_geometry(conn, native: str, workspace: str = ""):
    rows = await conn.fetch(
        """
        SELECT f_table_schema, f_geometry_column, "type", srid
        FROM geometry_columns
        WHERE lower(f_table_name) = lower($1)
        ORDER BY f_table_schema
        """,
        native,
    )
    if rows:
        tokens = [t for t in _normalize(workspace).split("_") if len(t) > 3]
        for row in rows:
            schema_norm = _normalize(row["f_table_schema"])
            if any(token in schema_norm for token in tokens):
                return dict(row)
        return dict(rows[0])

    rows = await conn.fetch(
        """
        SELECT r_table_schema AS f_table_schema, NULL AS f_geometry_column,
               'RASTER' AS "type", srid
        FROM raster_columns
        WHERE lower(r_table_name) = lower($1)
        ORDER BY r_table_schema
        """,
        native,
    )
    if rows:
        tokens = [t for t in _normalize(workspace).split("_") if len(t) > 3]
        for row in rows:
            schema_norm = _normalize(row["f_table_schema"])
            if any(token in schema_norm for token in tokens):
                return dict(row)
        return dict(rows[0])
    return {}


async def _table_fields(conn, schema: str, table: str):
    if not schema or not table:
        return []
    rows = await conn.fetch(
        """
        SELECT column_name, data_type, is_nullable
        FROM information_schema.columns
        WHERE table_schema = $1 AND table_name = $2
        ORDER BY ordinal_position
        """,
        schema,
        table,
    )
    return [dict(r) for r in rows]


async def _estimated_count(conn, schema: str, table: str):
    if not schema or not table:
        return None
    value = await conn.fetchval(
        """
        SELECT CASE WHEN c.reltuples < 0 THEN NULL ELSE c.reltuples::bigint END
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1 AND c.relname = $2
        """,
        schema,
        table,
    )
    return int(value) if value is not None else None


def _summary(native, schema, table, geom_type, count, epsg, fields, layer_name):
    lines = [
        ABSTRACT,
        "",
        "── INFORMACIÓN DE LA CAPA ──",
        f"  Nombre en GeoServer: {layer_name}",
        f"  Esquema PostGIS:     {schema or '—'}",
        f"  Tabla:               {table or native}",
        "",
        "── INFORMACIÓN GEOMÉTRICA ──",
        f"  Tipo de geometría:   {geom_type or '—'}",
        f"  Número de entidades: {count if count is not None else '—'}",
        f"  Sistema de referencia: {_crs_name(epsg)} (EPSG:{epsg})" if epsg else "  Sistema de referencia: -",
        "",
        "── ESTRUCTURA DE ATRIBUTOS ──",
        f"  Número de campos: {len(fields)}",
    ]
    for idx, field in enumerate(fields, start=1):
        lines.append(
            f"  [{idx}] {field['column_name']}  ({field['data_type']})"
        )
    return "\n".join(lines)


async def main(force_summary: bool = False):
    groups = await GeoServerService.get_workspaces_with_layers()
    layers = [layer for group in groups for layer in (group.get("layers") or [])]
    print(f"Capas en GeoServer: {len(layers)}")

    conn = await asyncpg.connect(settings.DATABASE_URL)
    inserted = updated = 0

    try:
        for layer in layers:
            ident = layer.get("id") or ""
            native = layer.get("native") or ident.split(":")[-1]
            layer_name = layer.get("name") or native
            workspace = ident.split(":")[0] if ":" in ident else ""

            geo = await _resolve_geometry(conn, native, workspace)
            schema = geo.get("f_table_schema") or workspace
            table = native
            geom_type = geo.get("type")
            epsg = geo.get("srid")
            fields = await _table_fields(conn, schema, table)
            field_names = [f["column_name"] for f in fields]
            count = await _estimated_count(conn, schema, table)

            identifier = f"{schema}.{table}" if schema and table else ident
            title = layer_name or native
            summary = _summary(
                native, schema, table, geom_type, count, epsg, fields, layer_name
            )
            keywords = _keywords(native, field_names)
            now = datetime.now()

            existing = await conn.fetchval(
                "SELECT id FROM metadatos.metadata_capa "
                "WHERE lower(trim(identificador)) = lower(trim($1)) LIMIT 1",
                identifier,
            )
            if not existing:
                existing = await conn.fetchval(
                    "SELECT id FROM metadatos.metadata_capa "
                    "WHERE lower(trim(nombre_tabla_capa)) = lower(trim($1)) "
                    "ORDER BY id LIMIT 1",
                    native,
                )

            if existing:
                await conn.execute(
                    """
                    UPDATE metadatos.metadata_capa
                       SET titulo = COALESCE(NULLIF(titulo, ''), $2),
                           resumen = CASE
                               WHEN $17::boolean THEN $3
                               ELSE COALESCE(NULLIF(resumen, ''), $3)
                           END,
                           fuente = COALESCE(NULLIF(fuente, ''), 'Datos heredados'),
                           categorias_iso = CASE
                               WHEN categorias_iso IS NULL
                                    OR btrim(categorias_iso) IN ('', '[]')
                               THEN $4 ELSE categorias_iso END,
                           palabras_clave = CASE
                               WHEN palabras_clave IS NULL
                                    OR btrim(palabras_clave) IN ('', '[]')
                               THEN $5 ELSE palabras_clave END,
                           cuotas = COALESCE(NULLIF(cuotas, ''), $6),
                           licencias = COALESCE(NULLIF(licencias, ''), $7),
                           derechos = COALESCE(NULLIF(derechos, ''), $8),
                           restricciones = COALESCE(NULLIF(restricciones, ''), $9),
                           crs_epsg = COALESCE(crs_epsg, $10),
                           crs_nombre = CASE WHEN $16::text IS NOT NULL THEN $16::text ELSE crs_nombre END,
                           tipo_geometria = COALESCE(NULLIF(tipo_geometria, ''), $11),
                           num_entidades = COALESCE(num_entidades, $12),
                           num_campos = COALESCE(NULLIF(num_campos, 0), $13),
                           esquema_capa = COALESCE(NULLIF(esquema_capa, ''), $14),
                           nombre_tabla_capa = COALESCE(NULLIF(nombre_tabla_capa, ''), $15)
                     WHERE id = $1
                    """,
                    existing,
                    title,
                    summary,
                    json.dumps(CATEGORIES, ensure_ascii=False),
                    json.dumps(keywords, ensure_ascii=False),
                    FEES,
                    LICENSES,
                    RIGHTS,
                    RESTRICTIONS,
                    epsg,
                    geom_type,
                    count,
                    len(fields),
                    schema,
                    table,
                    _crs_name(epsg),
                    force_summary,
                )
                meta_id = existing
                updated += 1
            else:
                meta_id = await conn.fetchval(
                    """
                    INSERT INTO metadatos.metadata_capa (
                        identificador, titulo, tipo, idioma, resumen,
                        categorias_iso, palabras_clave, cuotas, licencias,
                        derechos, restricciones, crs_epsg, crs_nombre,
                        bbox_norte, bbox_sur, bbox_este, bbox_oeste,
                        z_maxima, z_minima, historial, esquema_capa,
                        nombre_tabla_capa, archivo_origen, num_entidades,
                        tipo_geometria, num_campos, fuente, fecha_carga
                    ) VALUES (
                        $1, $2, 'dataset', 'ES', $3,
                        $4, $5, $6, $7,
                        $8, $9, $10, $11,
                        NULL, NULL, NULL, NULL,
                        0, 0, $12, $13,
                        $14, '', $15,
                        $16, $17, 'Datos heredados', NOW()
                    )
                    RETURNING id
                    """,
                    identifier,
                    title,
                    summary,
                    json.dumps(CATEGORIES, ensure_ascii=False),
                    json.dumps(keywords, ensure_ascii=False),
                    FEES,
                    LICENSES,
                    RIGHTS,
                    RESTRICTIONS,
                    epsg,
                    _crs_name(epsg),
                    f"Generado automáticamente desde PostGIS: {now:%Y-%m-%d %H:%M:%S}",
                    schema,
                    table,
                    count,
                    geom_type,
                    len(fields),
                )
                inserted += 1

            has_contact = await conn.fetchval(
                "SELECT EXISTS (SELECT 1 FROM metadatos.metadata_contacto WHERE metadata_id = $1)",
                meta_id,
            )
            if not has_contact:
                await conn.execute(
                    """
                    INSERT INTO metadatos.metadata_contacto (
                        metadata_id, nombre, rol, organizacion, posicion,
                        correo_electronico, voz, fax, direccion, tipo,
                        codigo_postal, ciudad, area_administrativa, pais
                    ) VALUES ($1,$2,$3,$4,$5,'','','','',$6,'','','','')
                    """,
                    meta_id,
                    CONTACT["nombre"],
                    CONTACT["rol"],
                    CONTACT["organizacion"],
                    CONTACT["posicion"],
                    CONTACT["tipo"],
                )

            has_words = await conn.fetchval(
                "SELECT EXISTS (SELECT 1 FROM metadatos.metadata_palabra_clave WHERE metadata_id = $1)",
                meta_id,
            )
            if not has_words:
                for word in keywords:
                    await conn.execute(
                        """
                        INSERT INTO metadatos.metadata_palabra_clave
                            (metadata_id, concepto, palabra)
                        VALUES ($1, 'GEMET', $2)
                        """,
                        meta_id,
                        word,
                    )
                for category in CATEGORIES:
                    await conn.execute(
                        """
                        INSERT INTO metadatos.metadata_palabra_clave
                            (metadata_id, concepto, palabra)
                        VALUES ($1, 'ISO Topic Category', $2)
                        """,
                        meta_id,
                        category,
                    )

            has_fields = await conn.fetchval(
                "SELECT EXISTS (SELECT 1 FROM metadatos.metadata_campo WHERE metadata_id = $1)",
                meta_id,
            )
            if not has_fields and fields:
                for field in fields:
                    await conn.execute(
                        """
                        INSERT INTO metadatos.metadata_campo
                            (metadata_id, nombre, tipo, nulos, unicos, ejemplo)
                        VALUES ($1, $2, $3, 0, 0, '')
                        """,
                        meta_id,
                        field["column_name"],
                        field["data_type"],
                    )

            print(f"OK {identifier} -> id={meta_id}")
    finally:
        await conn.close()

    print(f"Listo. Insertados: {inserted} · Actualizados: {updated} · Total: {len(layers)}")


def _parse_args():
    parser = argparse.ArgumentParser(
        description='Inyecta metadatos genéricos en todas las capas.')
    parser.add_argument(
        '--force-summary',
        action='store_true',
        help='Sobrescribe el resumen de todas las capas con el texto genérico.',
    )
    return parser.parse_args()


if __name__ == "__main__":
    args = _parse_args()
    asyncio.run(main(force_summary=args.force_summary))
