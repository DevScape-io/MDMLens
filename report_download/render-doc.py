#!/usr/bin/env python3
"""
MDMLens — print one report document to PDF.

server.js builds the report as a single HTML file (build-report.js) and calls:

    render-doc.py --html report.html --output report.pdf --footer "MDMLens v… · Source: …"

Headless Chromium lays it out on US Letter with a running footer
("<footer text>   Page N of M"). No data handling happens here.

Prerequisite:  pip install playwright && playwright install chromium
"""
import argparse
import html
import sys
from pathlib import Path

try:
    from playwright.sync_api import sync_playwright
except ImportError:
    sys.exit("'playwright' is not installed. Run: pip install playwright && playwright install chromium")

FOOTER = (
    '<div style="width:100%; box-sizing:border-box; padding:0 0.58in; font-family:Inter,Arial,Helvetica,sans-serif; '
    'font-size:8.5px; color:#4A5568; display:flex; justify-content:space-between;">'
    '<span>{text}</span>'
    '<span>Page <span class="pageNumber"></span> of <span class="totalPages"></span></span>'
    '</div>'
)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--html", required=True)
    ap.add_argument("--output", required=True)
    ap.add_argument("--footer", default="MDMLens")
    args = ap.parse_args()

    src = Path(args.html).resolve()
    if not src.exists():
        sys.exit(f"HTML file not found: {src}")

    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        try:
            # The document is built from Jamf data (device and people names).
            # It is all escaped, but should anything ever slip through, it
            # still can't run script or reach anything: JavaScript is off and
            # every request except the document itself is refused (its fonts
            # are inside it, as data: URLs).
            page = browser.new_page(java_script_enabled=False)
            own = src.as_uri()
            page.route("**/*", lambda route: route.continue_() if route.request.url == own else route.abort())
            page.goto(own, wait_until="load", timeout=45_000)
            try:
                page.evaluate("() => document.fonts && document.fonts.ready")
            except Exception:  # noqa: BLE001 - only a wait; the fonts are already in the page
                pass
            page.pdf(
                path=args.output,
                format="Letter",
                print_background=True,
                display_header_footer=True,
                header_template="<span></span>",
                footer_template=FOOTER.format(text=html.escape(args.footer)),
                margin={"top": "0.55in", "right": "0.58in", "bottom": "0.7in", "left": "0.58in"},
            )
        finally:
            browser.close()
    print(f"wrote {args.output}")


if __name__ == "__main__":
    main()
