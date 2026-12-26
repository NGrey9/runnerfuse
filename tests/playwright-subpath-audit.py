#!/usr/bin/env python3
"""
Playwright Chromium Subpath Audit for RunnerFuse v1.2.0 (docs/).

Mounts docs/ at GitHub Pages subpath `/runnerfuse/` on 127.0.0.1 and verifies:
  1. Static security hygiene: exact Strict CSP `connect-src 'none'`, 0 CDNs,
     0 raw HTML/code sinks, 0 inline on*/style=, 0 pro-pack/ or .zip leakage,
     0 GH013 private key markers, and exact 2/2 live Polar.sh USD checkout links
     with target="_blank" rel="noopener noreferrer".
  2. All 4 HTML pages (index.html, privacy.html, terms.html, refund.html) render
     cleanly at Desktop (1440x900) and Mobile (390x844) with 0 console errors,
     0 page errors, 0 failed responses (>=400), 0 external requests, 0 dialogs,
     and 0px horizontal overflow.
  3. Exact 2/2 live Polar.sh USD checkout links (Indie $39 + Team Org $129) verify
     in the rendered DOM (`polarLinksVerified: 2`), and interactive Analyzer presets,
     1-click auto-hardening to 100/100 PASS, and BigInt Cost Calculator all work.
  4. Active XSS probe injected into #wf-yaml-input triggers zero script execution
     in both live workbench DOM and exported Printable HTML Report
     (`window.__xss === undefined`, 0 dialogs).
"""

from __future__ import annotations

import http.server
import json
import os
import re
import socketserver
import threading
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
DOCS_DIR = ROOT / "docs"
SUBPATH = "/runnerfuse"

EXPECTED_CSP = (
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; "
    "font-src 'self'; connect-src 'none'; base-uri 'none'; form-action 'none'; object-src 'none';"
)

EXPECTED_POLAR_LINKS = {
    "https://buy.polar.sh/polar_cl_GgOPdjmB2jJVqeBFtTG6yPl75nRbScQDl8KXu2HGcKp",
    "https://buy.polar.sh/polar_cl_mQYGjLkcAirzHpv16nnM7lzfBu2PnouGH9Xx44cfo2W",
}

EXPECTED_PRO_ZIP_SHA256 = (
    "8350fad59b73526798cb0d2526c7a316a3c839362588af6c77c6b98300c2b9ae"
)

VIEWPORTS = [
    ("desktop-1440x900", {"width": 1440, "height": 900}),
    ("mobile-390x844", {"width": 390, "height": 844}),
]

PAGES = ["index.html", "privacy.html", "terms.html", "refund.html"]


def _launch_browser(p):
    candidates = [
        {"headless": True},
        {"headless": True, "channel": "chrome"},
        {"headless": True, "channel": "msedge"},
    ]
    ms_pw = Path(os.environ.get("LOCALAPPDATA", "")) / "ms-playwright"
    if ms_pw.is_dir():
        for exe in sorted(ms_pw.glob("chromium-*/chrome-win*/chrome.exe"), reverse=True):
            candidates.append({"headless": True, "executable_path": str(exe)})
    for kwargs in candidates:
        try:
            return p.chromium.launch(**kwargs)
        except Exception:
            continue
    raise RuntimeError("No Chromium/Chrome/Edge executable available for Playwright")


class SubpathHandler(http.server.SimpleHTTPRequestHandler):
    def translate_path(self, path: str) -> str:
        clean = path.split("?", 1)[0].split("#", 1)[0]
        if clean == SUBPATH or clean == SUBPATH + "/":
            rel = "index.html"
        elif clean.startswith(SUBPATH + "/"):
            rel = clean[len(SUBPATH) + 1 :]
        else:
            return str(DOCS_DIR / "__subpath_violation_404__")
        return str((DOCS_DIR / rel).resolve())

    def log_message(self, format: str, *args) -> None:
        return


class ReusableTCPServer(socketserver.TCPServer):
    allow_reuse_address = True


def start_local_server():
    server = ReusableTCPServer(("127.0.0.1", 0), SubpathHandler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, port


def run_static_security_audit() -> None:
    assert not (ROOT / "pro-pack").exists(), "Commercial pro-pack/ directory must not exist in public MIT repo"
    zip_leaks = [
        p
        for p in ROOT.rglob("*.zip")
        if not any(part in {".git", "node_modules"} for part in p.parts)
    ]
    assert len(zip_leaks) == 0, f"Unexpected ZIP archive leaked into public MIT repo: {zip_leaks}"

    forbidden_html_patterns = [
        (re.compile(r"\bon[a-z]+\s*=", re.IGNORECASE), "inline on* handler"),
        (re.compile(r"\bstyle\s*=", re.IGNORECASE), "inline style="),
        (
            re.compile(
                r"https?://(?:cdn\.|unpkg\.|cdnjs\.|fonts\.googleapis|fonts\.gstatic)",
                re.IGNORECASE,
            ),
            "external CDN",
        ),
    ]
    for page_name in PAGES:
        text = (DOCS_DIR / page_name).read_text(encoding="utf-8")
        assert EXPECTED_CSP in text, f"Missing exact Strict CSP in docs/{page_name}"
        for pat, label in forbidden_html_patterns:
            assert not pat.search(text), f"Forbidden {label} found in docs/{page_name}"

    app_js = (DOCS_DIR / "app.js").read_text(encoding="utf-8")
    for sink in [
        re.compile(r"\binn" + r"erHTML\b"),
        re.compile(r"\bout" + r"erHTML\b"),
        re.compile(r"\binsertAdj" + r"acentHTML\b"),
        re.compile(r"\bdocument\.wr" + r"ite\b"),
        re.compile(r"\bev" + r"al\s*\("),
        re.compile(r"\bnew\s+Fun" + r"ction\b"),
    ]:
        assert not sink.search(app_js), f"Forbidden DOM/code sink {sink.pattern} in docs/app.js"

    index_html = (DOCS_DIR / "index.html").read_text(encoding="utf-8")
    found_polar = set(re.findall(r"https://buy\.polar\.sh/[A-Za-z0-9_-]+", index_html))
    assert found_polar == EXPECTED_POLAR_LINKS, f"Expected exact 2 Polar.sh links, got {found_polar}"
    assert "runnerfuse-pro-v1.0.0.zip" in index_html, "Missing runnerfuse-pro-v1.0.0.zip in docs/index.html"
    assert "88,888 B" in index_html, "Missing 88,888 B size in docs/index.html"
    assert EXPECTED_PRO_ZIP_SHA256 in index_html, "Missing pinned Pro ZIP SHA-256 in docs/index.html"

    # GH013 static private-key scan across repository text files
    priv_re = re.compile(
        r"-----BEGIN " + r"(?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?" + r"PRIVATE KEY-----"
    )
    for p in ROOT.rglob("*"):
        if any(part in {".git", "node_modules", "dist"} for part in p.parts):
            continue
        if p.is_file() and p.suffix in {".ts", ".js", ".mjs", ".json", ".pem", ".crt", ".yaml", ".yml", ".md", ".html", ".css"}:
            content = p.read_text(encoding="utf-8", errors="ignore")
            assert not priv_re.search(content), f"GH013 violation: private key marker found in {p}"


def run_audit() -> dict:
    run_static_security_audit()
    server, port = start_local_server()
    base_url = f"http://127.0.0.1:{port}{SUBPATH}"
    summary: dict = {
        "subpathBaseUrl": base_url,
        "pagesChecked": [],
        "polarLinksVerified": 0,
        "presetsVerified": False,
        "autoHardenVerified": False,
        "calculatorVerified": False,
        "xssProbePassed": False,
    }

    try:
        with sync_playwright() as p:
            browser = _launch_browser(p)
            try:
                for page_name in PAGES:
                    for vp_name, vp_size in VIEWPORTS:
                        context = browser.new_context(viewport=vp_size)
                        page = context.new_page()
                        console_errors: list[str] = []
                        page_errors: list[str] = []
                        failed_requests: list[str] = []
                        external_requests: list[str] = []
                        dialogs: list[str] = []

                        page.on(
                            "console",
                            lambda msg: console_errors.append(f"{msg.type}: {msg.text}")
                            if msg.type == "error"
                            else None,
                        )
                        page.on("pageerror", lambda err: page_errors.append(str(err)))
                        page.on("dialog", lambda dlg: (dialogs.append(dlg.message), dlg.dismiss()))
                        page.on(
                            "request",
                            lambda req: external_requests.append(req.url)
                            if not (
                                req.url.startswith(f"http://127.0.0.1:{port}/")
                                or req.url.startswith("data:")
                                or req.url.startswith("blob:")
                            )
                            else None,
                        )
                        page.on(
                            "response",
                            lambda resp: failed_requests.append(f"{resp.status} {resp.url}")
                            if resp.status >= 400
                            else None,
                        )

                        page.goto(f"{base_url}/{page_name}", wait_until="networkidle")
                        metrics = page.evaluate(
                            """() => {
                              const docEl = document.documentElement;
                              const body = document.body;
                              const h1 = document.querySelector('h1');
                              return {
                                innerWidth: window.innerWidth,
                                docScrollWidth: docEl.scrollWidth,
                                bodyScrollWidth: body.scrollWidth,
                                overflowPx: Math.max(docEl.scrollWidth, body.scrollWidth) - window.innerWidth,
                                h1Visible: Boolean(h1 && h1.getBoundingClientRect().height > 0),
                                xssType: typeof window.__xss,
                              };
                            }"""
                        )

                        assert len(console_errors) == 0, f"Console errors on {page_name} ({vp_name}): {console_errors}"
                        assert len(page_errors) == 0, f"Page errors on {page_name} ({vp_name}): {page_errors}"
                        assert len(failed_requests) == 0, f"Failed requests on {page_name} ({vp_name}): {failed_requests}"
                        assert len(external_requests) == 0, f"External requests on {page_name} ({vp_name}): {external_requests}"
                        assert len(dialogs) == 0, f"Unexpected dialogs on {page_name} ({vp_name}): {dialogs}"
                        assert metrics["overflowPx"] <= 0, (
                            f"Horizontal overflow {metrics['overflowPx']}px on {page_name} ({vp_name}): "
                            f"scrollWidth={metrics['docScrollWidth']} > innerWidth={metrics['innerWidth']}"
                        )
                        assert metrics["h1Visible"], f"Missing visible <h1> on {page_name} ({vp_name})"
                        assert metrics["xssType"] == "undefined"

                        if page_name == "index.html" and vp_name == "desktop-1440x900":
                            # Verify exact 2/2 live Polar.sh checkout links in rendered DOM
                            polar_anchors = page.evaluate(
                                """() => Array.from(document.querySelectorAll('a[href^="https://buy.polar.sh/"]'))
                                  .map((a) => ({
                                    href: a.getAttribute('href'),
                                    rel: a.getAttribute('rel') || '',
                                    target: a.getAttribute('target') || '',
                                    checkoutId: a.getAttribute('data-polar-checkout') || '',
                                  }))"""
                            )
                            polar_hrefs = {item["href"] for item in polar_anchors}
                            assert polar_hrefs == EXPECTED_POLAR_LINKS, (
                                f"DOM Polar.sh link mismatch: got {polar_hrefs}"
                            )
                            assert len(polar_anchors) == 2, (
                                f"Expected exactly 2 Polar.sh anchors, found {len(polar_anchors)}"
                            )
                            for item in polar_anchors:
                                assert item["target"] == "_blank", f"Polar link missing target=_blank: {item}"
                                assert "noopener" in item["rel"] and "noreferrer" in item["rel"], (
                                    f"Polar link missing rel='noopener noreferrer': {item}"
                                )
                            summary["polarLinksVerified"] = len(polar_hrefs)

                            # Verify Preset 1 (Runaway Matrix & Missing Timeout) boots with critical score
                            score_p1 = page.locator("#kpi-score-val").inner_text().strip()
                            assert "100/100" not in score_p1, f"Expected vulnerable score on Preset 1, got {score_p1}"
                            waste_p1 = page.locator("#kpi-waste-val").inner_text().strip()
                            assert waste_p1.startswith("$") and waste_p1 != "$0.00/mo", (
                                f"Expected non-zero monthly waste on Preset 1, got {waste_p1}"
                            )

                            # Switch to Preset 2 (Supply-Chain Unpinned + Token Risk)
                            page.click("#preset-supply-chain")
                            findings_p2 = page.locator("#kpi-findings-val").inner_text().strip()
                            assert findings_p2 != "0 Issues", f"Expected issues on Preset 2, got {findings_p2}"

                            # Switch to Preset 3 (Hardened Budget-Guarded Workflow) -> 100/100 PASS
                            page.click("#preset-hardened")
                            score_p3 = page.locator("#kpi-score-val").inner_text().strip()
                            findings_p3 = page.locator("#kpi-findings-val").inner_text().strip()
                            assert "100/100" in score_p3 and "PASS" in score_p3, (
                                f"Expected 100/100 PASS on Preset 3, got {score_p3}"
                            )
                            assert findings_p3 == "0 Issues", f"Expected 0 Issues on Preset 3, got {findings_p3}"
                            summary["presetsVerified"] = True

                            # Verify 1-Click Auto-Hardening on Preset 1 upgrades to 100/100 PASS
                            page.click("#preset-runaway-matrix")
                            page.click("#btn-apply-harden")
                            hardened_score = page.locator("#kpi-score-val").inner_text().strip()
                            hardened_findings = page.locator("#kpi-findings-val").inner_text().strip()
                            assert "100/100" in hardened_score and "PASS" in hardened_score, (
                                f"1-click harden did not reach 100/100 PASS: {hardened_score}"
                            )
                            assert hardened_findings == "0 Issues", (
                                f"1-click harden still left issues: {hardened_findings}"
                            )
                            summary["autoHardenVerified"] = True

                            # Verify Interactive AI CI Loop Cost Calculator responds live
                            before_runaway = page.locator("#out-runaway").inner_text().strip()
                            page.fill("#calc-runs", "100")
                            after_runaway = page.locator("#out-runaway").inner_text().strip()
                            assert before_runaway != after_runaway, (
                                f"Cost calculator did not update ({before_runaway} vs {after_runaway})"
                            )
                            summary["calculatorVerified"] = True

                            # Active XSS probe injected into #wf-yaml-input + Printable HTML Report
                            xss_yaml = (
                                'name: "<img src=x onerror=window.__xss=1><script>window.__xss=2</script>"\n'
                                "on: [push, pull_request]\n"
                                "jobs:\n"
                                "  build:\n"
                                "    runs-on: macos-latest\n"
                                "    steps:\n"
                                "      - uses: actions/checkout@v4\n"
                                '      - run: echo "<svg/onload=window.__xss=3>"\n'
                            )
                            page.fill("#wf-yaml-input", xss_yaml)

                            xss_check = page.evaluate(
                                """() => {
                                  const rawYaml = document.getElementById('wf-yaml-input').value;
                                  return {
                                    xssType: typeof window.__xss,
                                    diffText: document.getElementById('wf-diff-viewer').textContent || '',
                                    printableHtml: window.RunnerFuseAnalyzer.buildPrintableHtmlReport(rawYaml),
                                  };
                                }"""
                            )
                            assert xss_check["xssType"] == "undefined", "XSS executed in RunnerFuse Analyzer DOM!"
                            assert "<img src=x onerror=window.__xss=1>" in xss_check["diffText"], (
                                "XSS payload should render literally as escaped text in diff viewer"
                            )

                            # Load generated printable HTML report in a fresh Chromium page to prove 0 XSS
                            report_page = context.new_page()
                            report_errors: list[str] = []
                            report_dialogs: list[str] = []
                            report_page.on("pageerror", lambda err: report_errors.append(str(err)))
                            report_page.on(
                                "dialog",
                                lambda dlg: (report_dialogs.append(dlg.message), dlg.dismiss()),
                            )
                            report_page.set_content(xss_check["printableHtml"], wait_until="load")
                            report_xss = report_page.evaluate("() => typeof window.__xss")
                            assert report_xss == "undefined", "XSS executed inside Printable HTML report!"
                            assert len(report_errors) == 0, f"Printable HTML page errors: {report_errors}"
                            assert len(report_dialogs) == 0, f"Printable HTML dialogs: {report_dialogs}"
                            report_page.close()

                            assert len(dialogs) == 0, f"Dialogs triggered during XSS probe: {dialogs}"
                            assert len(console_errors) == 0, f"Console errors after interactions: {console_errors}"
                            assert len(page_errors) == 0, f"Page errors after interactions: {page_errors}"
                            summary["xssProbePassed"] = True

                        summary["pagesChecked"].append(
                            {
                                "page": page_name,
                                "viewport": vp_name,
                                "overflowPx": metrics["overflowPx"],
                                "consoleErrors": len(console_errors),
                                "pageErrors": len(page_errors),
                                "failedRequests": len(failed_requests),
                                "externalRequests": len(external_requests),
                            }
                        )
                        context.close()
            finally:
                browser.close()
    finally:
        server.shutdown()
        server.server_close()

    return summary


if __name__ == "__main__":
    result = run_audit()
    print(json.dumps({"status": "PASS", **result}, indent=2))
