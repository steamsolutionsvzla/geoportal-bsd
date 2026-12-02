# app/api/reports.py
# Generación de reportes (PDF y Excel) en el servidor.
#
# El frontend envía un resumen de los datos ya calculados (point-in-polygon
# en el navegador) y el backend renderiza el archivo final con ReportLab (PDF)
# u openpyxl (Excel). Esto evita los falsos positivos de antivirus que
# provocaba jsPDF al generar el binario en el cliente.
import base64
import io
import logging
import re
from datetime import datetime
from html import escape as _html_escape
from typing import Any, Dict, List, Literal, Optional
from urllib.parse import quote

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import Response
from openpyxl import Workbook
from openpyxl.styles import Font, PatternFill
from pydantic import BaseModel, Field
from reportlab.lib import colors
from reportlab.lib.enums import TA_CENTER
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle
from reportlab.lib.units import mm
from reportlab.lib.utils import ImageReader
from reportlab.pdfgen import canvas as _canvas
from reportlab.platypus import Image, Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle
from starlette.concurrency import run_in_threadpool

from app.api.deps import auth_guard
from app.models.user import CurrentUser

router = APIRouter(prefix="/api/v1/reports", tags=["Reports"])

logger = logging.getLogger("app.api.reports")

# Colores corporativos (coinciden con los del reporte anterior en jsPDF).
PRIMARY = colors.HexColor("#1A365D")
SECONDARY = colors.HexColor("#3182CE")
GREY_BORDER = colors.HexColor("#B4B4B4")
LIGHT_GREY = colors.HexColor("#F0F0F0")
FOOTER_LINE = colors.HexColor("#C8C8C8")
FOOTER_TEXT = colors.HexColor("#646464")

MARGIN = 14 * mm
PAGE_W, PAGE_H = A4

# Claves de atributo que se excluyen del detalle Excel (igual que en el cliente).
_EXCLUDED_KEYS = {"id", "geoid", "gid", "objectid"}

# Tope de filas por capa en el PDF: con miles de elementos el reporte se vuelve
# inmanejable; el Excel conserva el detalle completo.
MAX_PDF_ROWS_PER_LAYER = 500


class ReportRequest(BaseModel):
    etiqueta: Literal["Estado", "Bloque", "Área", "Intersección"] = "Estado"
    nombre: str = Field(default="Reporte", max_length=120)
    total: int = 0
    detalle: Dict[str, List[Dict[str, Any]]] = Field(default_factory=dict)
    logo_base64: Optional[str] = None
    # Captura JPEG (data URL o base64) del mapa con el análisis resaltado.
    mapa_base64: Optional[str] = None


# ---------------------------------------------------------------------------
# Utilidades
# ---------------------------------------------------------------------------
def _sanitize_filename(name: str) -> str:
    name = (name or "").strip() or "reporte"
    name = re.sub(r'[\\/:*?"<>|\x00-\x1f]', "_", name)
    name = name.replace("..", "_")
    name = re.sub(r"\s+", "_", name)
    return name[:80] or "reporte"


def _content_disposition(filename: str) -> str:
    # filename en ASCII (safe) + filename* para acentos (RFC 5987).
    ascii_name = re.sub(r"[^\x00-\x7f]+", "_", filename) or "reporte"
    return f"attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{quote(filename)}"


def _decode_logo(logo_base64: Optional[str]) -> Optional[bytes]:
    if not logo_base64:
        return None
    try:
        data = logo_base64.split(",", 1)[1] if "," in logo_base64 else logo_base64
        return base64.b64decode(data)
    except Exception:
        return None


def _decode_image(image_base64: Optional[str]) -> Optional[bytes]:
    """Decodifica una imagen base64/data-URL con un tope de tamaño."""
    if not image_base64:
        return None
    # ~12 MB de base64 equivalen a ~9 MB de imagen: suficiente para un JPEG.
    if len(image_base64) > 12_000_000:
        return None
    try:
        data = image_base64.split(",", 1)[1] if "," in image_base64 else image_base64
        raw = base64.b64decode(data, validate=False)
        if len(raw) > 9 * 1024 * 1024:
            return None
        return raw
    except Exception:
        return None


def _is_excluded(key: str) -> bool:
    lk = key.lower()
    return lk in _EXCLUDED_KEYS or lk.endswith("_id") or lk.startswith("id_")


def _sanitize_sheet_name(name: str) -> str:
    name = re.sub(r"[\\/:*?\[\]]", "_", name)
    name = name.strip()[:31] or "Hoja"
    return name


# ---------------------------------------------------------------------------
# PDF (ReportLab)
# ---------------------------------------------------------------------------
class NumberedCanvas(_canvas.Canvas):
    """Canvas que dibuja el pie de página con 'Página X de Y'."""

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self._saved_page_states = []

    def showPage(self):
        self._saved_page_states.append(dict(self.__dict__))
        self._startPage()

    def save(self):
        total = len(self._saved_page_states)
        for state in self._saved_page_states:
            self.__dict__.update(state)
            self._draw_footer(total)
            super().showPage()
        super().save()

    def _draw_footer(self, total: int):
        fecha = datetime.now().strftime("%d/%m/%Y")
        self.saveState()
        self.setStrokeColor(FOOTER_LINE)
        self.setLineWidth(0.3)
        self.line(MARGIN, 12 * mm, PAGE_W - MARGIN, 12 * mm)
        self.setFont("Helvetica", 7)
        self.setFillColor(FOOTER_TEXT)
        self.drawRightString(PAGE_W - MARGIN, 6 * mm, f"Página {self._pageNumber} de {total}")
        self.drawString(MARGIN, 6 * mm, f"Generado: {fecha}")
        self.restoreState()


def _attr_headers(items: List[Dict[str, Any]]) -> List[str]:
    """Columnas de la tabla de atributos, en orden de aparición."""
    headers: List[str] = []
    for props in items or []:
        for key in (props or {}):
            if key not in headers and not _is_excluded(key):
                headers.append(key)
    return headers


def _attr_value(value: Any, max_len: int = 220) -> str:
    if value is None or value == "":
        return "—"
    if isinstance(value, bool):
        return "Sí" if value else "No"
    if isinstance(value, dict):
        try:
            import json
            value = json.dumps(value, ensure_ascii=False)
        except Exception:
            value = str(value)
    elif isinstance(value, list):
        value = ", ".join(str(v) for v in value)
    text = str(value).strip()
    if len(text) > max_len:
        text = text[: max_len - 1] + "…"
    return text or "—"


def _build_attribute_tables(req: ReportRequest, section_style) -> list:
    """Un bloque de tabla por capa con los atributos de los elementos filtrados."""
    flow = []
    detalle = req.detalle or {}
    if not any(lista for lista in detalle.values()):
        return flow

    cell_style = ParagraphStyle(
        "AttrCell", fontName="Helvetica", fontSize=6.4, leading=7.6,
        textColor=colors.HexColor("#1F2937"),
    )
    head_style = ParagraphStyle(
        "AttrHead", fontName="Helvetica-Bold", fontSize=6.4, leading=7.6,
        textColor=colors.white,
    )
    sub_style = ParagraphStyle(
        "AttrLayer", fontName="Helvetica-Bold", fontSize=9,
        textColor=PRIMARY, leading=11, spaceBefore=2 * mm, spaceAfter=1.5 * mm,
    )

    flow.append(Paragraph("Tabla de atributos de los elementos", section_style))
    content_width = PAGE_W - 2 * MARGIN

    for capa, lista in detalle.items():
        todos = [p for p in (lista or []) if isinstance(p, dict)]
        if not todos:
            continue

        total_items = len(todos)
        headers = _attr_headers(todos)
        items = todos[:MAX_PDF_ROWS_PER_LAYER]
        flow.append(Paragraph(
            f"{_html_escape(str(capa))} · {total_items} elemento(s)", sub_style))

        if not headers:
            flow.append(Paragraph("Sin atributos para mostrar.", cell_style))
            continue

        n_cols = len(headers) + 1
        first_w = 8 * mm
        rest_w = max((content_width - first_w) / len(headers), 10 * mm)
        col_widths = [first_w] + [rest_w] * len(headers)

        data = [[Paragraph("#", head_style)] +
                [Paragraph(_html_escape(h), head_style) for h in headers]]
        for i, props in enumerate(items, start=1):
            data.append(
                [Paragraph(str(i), cell_style)] +
                [Paragraph(_html_escape(_attr_value(props.get(h))), cell_style)
                 for h in headers]
            )

        table = Table(data, colWidths=col_widths, repeatRows=1)
        table.setStyle(TableStyle([
            ("BACKGROUND", (0, 0), (-1, 0), SECONDARY),
            ("GRID", (0, 0), (-1, -1), 0.25, GREY_BORDER),
            ("ROWBACKGROUNDS", (0, 1), (-1, -1), [colors.white, LIGHT_GREY]),
            ("VALIGN", (0, 0), (-1, -1), "TOP"),
            ("TOPPADDING", (0, 0), (-1, -1), 2.5),
            ("BOTTOMPADDING", (0, 0), (-1, -1), 2.5),
            ("LEFTPADDING", (0, 0), (-1, -1), 3),
            ("RIGHTPADDING", (0, 0), (-1, -1), 3),
        ]))
        flow.append(table)
        if total_items > len(items):
            flow.append(Paragraph(
                f"Se muestran los primeros {len(items)} de {total_items} elementos. "
                "Descargue el Excel para el detalle completo.",
                cell_style,
            ))
        flow.append(Spacer(1, 4 * mm))

    return flow


def _build_pdf(req: ReportRequest, stats: Optional[Dict[str, Any]] = None) -> bytes:
    buf = io.BytesIO()
    doc = SimpleDocTemplate(
        buf,
        pagesize=A4,
        rightMargin=MARGIN,
        leftMargin=MARGIN,
        topMargin=MARGIN,
        bottomMargin=18 * mm,
        title=f"Reporte Estratégico de Datos - {req.nombre}",
        author="BSD",
        subject=f"{req.etiqueta}: {req.nombre}",
        creator="BSD",
    )

    story = []

    # Logo (opcional).
    logo_bytes = _decode_logo(req.logo_base64)
    if logo_bytes is not None:
        try:
            lw, lh = ImageReader(io.BytesIO(logo_bytes)).getSize()
            logo_width = 38 * mm
            logo_height = logo_width * lh / lw
        except Exception:
            logo_width = 35 * mm
            logo_height = 12 * mm
        logo_img = Image(io.BytesIO(logo_bytes), width=logo_width, height=logo_height)
        logo_img.hAlign = "CENTER"
        story.append(logo_img)
        story.append(Spacer(1, 5 * mm))

    # Banda de cabecera: título + subtítulo.
    title_style = ParagraphStyle(
        "ReportTitle", fontName="Helvetica-Bold", fontSize=16,
        textColor=colors.white, alignment=TA_CENTER, leading=20,
    )
    subtitle_style = ParagraphStyle(
        "ReportSubtitle", fontName="Helvetica", fontSize=11,
        textColor=colors.white, alignment=TA_CENTER, leading=14,
    )
    band = Table(
        [
            [Paragraph("Reporte Estratégico de Datos", title_style)],
            [Paragraph(f"{req.etiqueta}: {req.nombre}", subtitle_style)],
        ],
        colWidths=[PAGE_W - 2 * MARGIN],
    )
    band.setStyle(TableStyle([
        ("BACKGROUND", (0, 0), (-1, -1), PRIMARY),
        ("TOPPADDING", (0, 0), (-1, -1), 8),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 8),
        ("LEFTPADDING", (0, 0), (-1, -1), 4),
        ("RIGHTPADDING", (0, 0), (-1, -1), 4),
        ("LINEBELOW", (0, -1), (-1, -1), 1.5, SECONDARY),
    ]))
    story.append(band)
    story.append(Spacer(1, 8 * mm))

    # Encabezado de sección.
    section_style = ParagraphStyle(
        "SectionTitle", fontName="Helvetica-Bold", fontSize=11.5,
        textColor=PRIMARY, leading=14, spaceAfter=3 * mm,
    )

    # Tabla resumen: capa -> cantidad.
    filas = [[capa, str(len(lista or []))] for capa, lista in (req.detalle or {}).items()]
    table_data = [["Capa / Elemento", "Cantidad"]] + filas
    content_width = PAGE_W - 2 * MARGIN
    summary = Table(table_data, colWidths=[content_width - 32 * mm, 32 * mm])
    summary.setStyle(TableStyle([
        ("BACKGROUND", (0, 0), (-1, 0), SECONDARY),
        ("TEXTCOLOR", (0, 0), (-1, 0), colors.white),
        ("FONTNAME", (0, 0), (-1, 0), "Helvetica-Bold"),
        ("FONTSIZE", (0, 0), (-1, -1), 9),
        ("ALIGN", (1, 0), (1, -1), "RIGHT"),
        ("GRID", (0, 0), (-1, -1), 0.25, GREY_BORDER),
        ("LINEBELOW", (0, 0), (-1, 0), 0.8, PRIMARY),
        ("ROWBACKGROUNDS", (0, 1), (-1, -1), [colors.white, LIGHT_GREY]),
        ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
        ("TOPPADDING", (0, 0), (-1, -1), 5),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 5),
        ("LEFTPADDING", (0, 0), (-1, -1), 7),
        ("RIGHTPADDING", (0, 0), (-1, -1), 7),
        ("BOX", (0, 0), (-1, -1), 0.5, GREY_BORDER),
    ]))
    story.append(Paragraph("Resumen del análisis", section_style))
    story.append(summary)
    story.append(Spacer(1, 6 * mm))

    # Total general en una tarjeta destacada.
    total_left_style = ParagraphStyle(
        "TotalLeft", fontName="Helvetica-Bold", fontSize=10,
        textColor=colors.white, leading=13,
    )
    total_right_style = ParagraphStyle(
        "TotalRight", fontName="Helvetica-Bold", fontSize=13,
        textColor=colors.white, alignment=TA_CENTER, leading=15,
    )
    total_card = Table(
        [[Paragraph("Total general de elementos", total_left_style),
          Paragraph(f"{req.total}", total_right_style)]],
        colWidths=[content_width - 45 * mm, 45 * mm],
    )
    total_card.setStyle(TableStyle([
        ("BACKGROUND", (0, 0), (-1, -1), PRIMARY),
        ("TEXTCOLOR", (0, 0), (-1, -1), colors.white),
        ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
        ("ALIGN", (0, 0), (0, -1), "LEFT"),
        ("ALIGN", (1, 0), (1, -1), "CENTER"),
        ("TOPPADDING", (0, 0), (-1, -1), 6),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 6),
        ("LEFTPADDING", (0, 0), (-1, -1), 8),
        ("RIGHTPADDING", (0, 0), (-1, -1), 8),
        ("LINEAFTER", (0, 0), (-1, -1), 0.8, SECONDARY),
    ]))
    story.append(total_card)
    story.append(Spacer(1, 8 * mm))

    # Imagen del mapa con la poligonal y los puntos resaltados.
    mapa_bytes = _decode_image(req.mapa_base64)
    if mapa_bytes:
        try:
            iw, ih = ImageReader(io.BytesIO(mapa_bytes)).getSize()
            max_w = content_width
            max_h = 105 * mm
            escala = min(max_w / iw, max_h / ih)
            ancho_imagen = iw * escala
            alto_imagen = ih * escala

            story.append(Paragraph("Poligonal", section_style))

            # Marco alrededor de la imagen del mapa.
            marco = Table(
                [[Image(
                    io.BytesIO(mapa_bytes),
                    width=ancho_imagen,
                    height=alto_imagen,
                )]],
                colWidths=[ancho_imagen],
            )
            marco.hAlign = "CENTER"
            marco.setStyle(TableStyle([
                ("BOX", (0, 0), (-1, -1), 1.3, PRIMARY),
                ("INNERGRID", (0, 0), (-1, -1), 0, colors.white),
                ("LEFTPADDING", (0, 0), (-1, -1), 0),
                ("RIGHTPADDING", (0, 0), (-1, -1), 0),
                ("TOPPADDING", (0, 0), (-1, -1), 0),
                ("BOTTOMPADDING", (0, 0), (-1, -1), 0),
            ]))
            story.append(marco)
            if stats is not None:
                stats["has_map"] = True
        except Exception as e:
            logger.warning("No se pudo incrustar la imagen del mapa en el PDF: %s", e)

    # Tabla de atributos de los elementos que caen dentro del filtro.
    story.extend(_build_attribute_tables(req, section_style))

    doc.build(story, canvasmaker=NumberedCanvas)
    return buf.getvalue()


# ---------------------------------------------------------------------------
# Excel (openpyxl)
# ---------------------------------------------------------------------------
def _build_excel(req: ReportRequest) -> bytes:
    wb = Workbook()
    header_font = Font(bold=True, color="FFFFFF")
    header_fill = PatternFill("solid", fgColor="3182CE")

    # --- Hoja "Resumen General" ---
    ws = wb.active
    ws.title = "Resumen General"
    ws.append(["Capa / Elemento", "Cantidad"])
    for capa, lista in (req.detalle or {}).items():
        ws.append([capa, len(lista or [])])
    for cell in ws[1]:
        cell.font = header_font
        cell.fill = header_fill

    # --- Hojas de detalle (una por capa) ---
    used_names = {"resumen general"}
    for capa, lista in (req.detalle or {}).items():
        if not lista:
            continue

        # Unión ordenada de claves no excluidas (orden de primera aparición).
        headers = ["#"]
        for props in lista:
            for key in props:
                if key not in headers and not _is_excluded(key):
                    headers.append(key)

        display = _sanitize_sheet_name(capa)
        sheet_name = display
        sheet_key = display.lower()
        n = 2
        while sheet_key in used_names:
            sheet_name = f"{display[:28]}_{n}"
            sheet_key = sheet_name.lower()
            n += 1
        used_names.add(sheet_key)

        ws_det = wb.create_sheet(title=sheet_name)
        ws_det.append(headers)
        for cell in ws_det[1]:
            cell.font = header_font
            cell.fill = header_fill

        for i, props in enumerate(lista, start=1):
            row = [i]
            for key in headers[1:]:
                v = props.get(key)
                row.append(v if v is not None else "")
            ws_det.append(row)

    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


# ---------------------------------------------------------------------------
# Endpoints
# ---------------------------------------------------------------------------
@router.post("/pdf")
async def generate_pdf_report(req: ReportRequest, user: CurrentUser = Depends(auth_guard)):
    stats: Dict[str, Any] = {}
    try:
        pdf = await run_in_threadpool(_build_pdf, req, stats)
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Error al generar el PDF: {e}")

    filename = f"Reporte_Datos_{_sanitize_filename(req.nombre)}.pdf"
    return Response(
        content=pdf,
        media_type="application/pdf",
        headers={
            "Content-Disposition": _content_disposition(filename),
            "X-Content-Type-Options": "nosniff",
            "X-Report-Has-Map": "1" if stats.get("has_map") else "0",
        },
    )


@router.post("/excel")
async def generate_excel_report(req: ReportRequest, user: CurrentUser = Depends(auth_guard)):
    try:
        data = await run_in_threadpool(_build_excel, req)
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Error al generar el Excel: {e}")

    filename = f"Reporte_Puntos_{_sanitize_filename(req.nombre)}.xlsx"
    return Response(
        content=data,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={
            "Content-Disposition": _content_disposition(filename),
            "X-Content-Type-Options": "nosniff",
        },
    )
