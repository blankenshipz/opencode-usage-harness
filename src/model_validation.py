"""Check configured model references against the running service's /api/model catalog.

Used by install.py's deploy preflight. Pure functions plus one entry point; every command goes
through the caller's runner, and nothing here writes a file or starts the service.
"""
from __future__ import annotations

import json
import re
import sys
import time
from pathlib import Path

TIERS = ("FAST", "BALANCED", "STRONG", "MAXIMUM")
REFERENCE_RE = re.compile(r"(openai|anthropic)/([A-Za-z0-9._-]+)#([A-Za-z0-9_-]+)")
# The first call for a project may load its plugins and providers, so a missing reference is
# re-read before it counts.
CATALOG_ATTEMPTS = 3
CATALOG_RETRY_SECONDS = 2.0


def parse_reference(value) -> tuple[str, str, str] | None:
    match = REFERENCE_RE.fullmatch(value) if isinstance(value, str) else None
    return match.groups() if match else None


def parse_catalog(out: str) -> list[dict] | None:
    """Models from an /api/model response ({"data": [...]} or a bare list), or None if unreadable."""
    try:
        value = json.loads(out)
    except (TypeError, ValueError):
        return None
    if isinstance(value, dict):
        value = value.get("data")
    if not isinstance(value, list) or not all(isinstance(item, dict) for item in value):
        return None
    return value


def missing_references(models: dict, catalog: list[dict]) -> list[str]:
    """One line per tier whose provider, model ID or variant the catalog does not list."""
    available: dict[tuple[str, str], set[str]] = {}
    for model in catalog:
        provider, name = model.get("providerID"), model.get("id")
        if not isinstance(provider, str) or not isinstance(name, str) or model.get("enabled") is False:
            continue
        variants = model.get("variants")
        names = {item.get("id") if isinstance(item, dict) else item for item in variants} if isinstance(variants, list) else set()
        available.setdefault((provider, name), set()).update(item for item in names if isinstance(item, str))
    problems = []
    for tier in TIERS:
        reference = parse_reference(models.get(tier))
        if reference is None:
            problems.append("%s: not a provider/model#variant reference" % tier)
            continue
        provider, name, variant = reference
        if not any(key[0] == provider for key in available):
            reason = "provider %s has no models in the catalog" % provider
        elif (provider, name) not in available:
            reason = "model %s is not in the catalog" % name
        elif variant not in available[(provider, name)]:
            reason = "variant %s is not offered" % variant
        else:
            continue
        problems.append("%s %s: %s" % (tier, models[tier], reason))
    return problems


def bridge_model_warning(bridge: dict, models: dict) -> str | None:
    """A warning when the bridge's fallback model is not one of the four tier references."""
    model = bridge.get("model") if isinstance(bridge, dict) else None
    if not isinstance(model, dict) or not isinstance(model.get("id"), str):
        return None
    wanted = (model.get("providerID"), model["id"], model.get("variant"))
    for tier in TIERS:
        reference = parse_reference(models.get(tier))
        # providerID and variant are compared only when the bridge names them.
        if reference and all(want is None or want == have for want, have in zip(wanted, reference)):
            return None
    label = "%s%s%s" % (wanted[0] + "/" if isinstance(wanted[0], str) else "", wanted[1],
                        "#" + wanted[2] if isinstance(wanted[2], str) else "")
    return "bridge model %s is not one of the FAST/BALANCED/STRONG/MAXIMUM references" % label


def _read_object(path: Path) -> dict | None:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return value if isinstance(value, dict) else None


def preflight(context, runner, service_running, sleep=time.sleep, warn_only: bool = False) -> bool:
    """False when the running service's catalog lacks a configured tier; otherwise True.

    `warn_only` (rollback, recover-live.sh, --allow-missing-models): a missing tier is a warning too. The
    running release may be the broken one (its provider failed to load), so it must not veto the way back.

    What cannot be checked (service stopped or status unknown, catalog unreadable) is a warning:
    `opencode api` would start a stopped service, and deploy may be the fix for a broken one."""
    def warn(message: str) -> None:
        print("deploy: warning: %s" % message, file=sys.stderr)

    models = _read_object(context.models)
    if models is None:
        warn("%s is missing or not a JSON object; model references not checked" % context.models)
        return True
    drift = bridge_model_warning(_read_object(context.bridge) or {}, models)
    if drift:
        warn("%s (%s); update it by hand if that is not intended" % (drift, context.bridge))
    try:
        running = service_running(context, runner)
    except RuntimeError as error:  # install.InstallError
        warn("%s; model references not checked" % error)
        return True
    if not running:
        warn("opencode service is not running; model references not checked against /api/model")
        return True
    header = ["-H", "x-opencode-directory:%s" % context.projects[0]] if context.projects else []
    problems = None
    for attempt in range(CATALOG_ATTEMPTS):
        if attempt:
            sleep(CATALOG_RETRY_SECONDS)
        code, out = runner(context.clean_wrapped(["opencode", "api", "GET", "/api/model", *header]),
                           cwd=str(context.root), timeout=30)
        catalog = parse_catalog(out) if code == 0 else None
        if catalog is not None:
            problems = missing_references(models, catalog)
            if not problems:
                return True
    if problems is None:
        warn("/api/model did not return a readable catalog; model references not checked")
        return True
    if warn_only:
        warn("%s names models the running service does not offer; continuing, because a rollback or recovery must "
             "not depend on the running release's catalog. Check /api/model after the restart:" % context.models)
        for line in problems:
            print("  %s" % line, file=sys.stderr)
        return True
    print("deploy refused: %s names models the running service does not offer. Nothing was changed; fix the "
          "references (docs/SETUP.md, Model upgrade checklist). A provider the current profile does not enable "
          "must be enabled with configure.py --replace and a service restart first. To recover a broken service, use "
          "rollback or --allow-missing-models:" % context.models, file=sys.stderr)
    for line in problems:
        print("  %s" % line, file=sys.stderr)
    return False
