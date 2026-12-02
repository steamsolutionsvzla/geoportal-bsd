# app/services/diccionario_export.py
"""
Exportación del diccionario de datos GIS a Excel (.xlsx).

Genera una única hoja `Campos` con el detalle de atributos de todas las
capas del catálogo. No incluye resúmenes, capas ni calidad: el diccionario
web ya muestra esa información y aquí solo interesa el listado de campos.

Solo depende de openpyxl (ya presente en requirements).
"""
from __future__ import annotations

import io
from datetime import datetime
from typing import Any, Dict, List

from openpyxl import Workbook
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter

CAB = Font(bold=True, color="FFFFFF")
FONDO_CAB = PatternFill("solid", fgColor="1F4E79")
WRAP = Alignment(wrap_text=True, vertical="top")


def _header(ws, headers: List[str], widths: List[int]) -> None:
    for idx, (title, width) in enumerate(zip(headers, widths), start=1):
        cell = ws.cell(row=1, column=idx, value=title)
        cell.font = CAB
        cell.fill = FONDO_CAB
        cell.alignment = Alignment(wrap_text=True, vertical="center")
        ws.column_dimensions[get_column_letter(idx)].width = width
    ws.freeze_panes = "A2"
    ws.auto_filter.ref = f"A1:{get_column_letter(len(headers))}{max(ws.max_row, 1)}"


def build_workbook(data: Dict[str, Any]) -> bytes:
    layers: List[Dict[str, Any]] = [
        layer for schema in data.get("schemas", []) for layer in schema.get("layers", [])
    ]

    wb = Workbook()
    ws = wb.active
    ws.title = "Campos"

    headers = [
        "Esquema", "Tabla", "Capa", "Campo", "Rol", "Tipo", "Longitud",
        "Fuente", "Ejemplo", "Comentario en BD",
    ]
    widths = [16, 42, 30, 28, 10, 22, 8, 24, 34, 40]
    _header(ws, headers, widths)

    for layer in layers:
        for field in layer.get("fields", []):
            ws.append([
                layer["schema"],
                layer["table"],
                layer.get("title") or "",
                field["name"],
                field.get("role"),
                field.get("type"),
                field.get("length"),
                layer.get("fuente") or "Datos heredados",
                field.get("doc_example"),
                field.get("comment") or "",
            ])

    for row in ws.iter_rows(min_row=2, max_row=ws.max_row):
        for cell in row:
            cell.alignment = WRAP

    buffer = io.BytesIO()
    wb.save(buffer)
    return buffer.getvalue()


def filename(prefix: str = "diccionario_geoportal") -> str:
    return f"{prefix}_{datetime.now():%Y%m%d_%H%M}.xlsx"
