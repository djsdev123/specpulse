.DEFAULT_GOAL := help
.PHONY: help setup test browser demo lens dogfood serve codespace openui

PYTHON ?= python3

help: ## List these targets
	@awk -F ':.*## ' '/^[a-z-]+:.*## / {printf "  make %-14s %s\n", $$1, $$2}' $(MAKEFILE_LIST)

setup: ## Install SpecPulse and its development tools (PYTHON picks the interpreter)
	$(PYTHON) -m pip install -e ".[dev]"

test: ## Run the tests of the amdahl command, its renderer and its lens page
	$(PYTHON) -m pytest tests/unit/test_core/test_amdahl.py tests/unit/test_core/test_openui_renderer.py \
		tests/unit/test_core/test_lens.py

browser: ## Test the lens page in a headless browser (needs Node and Playwright)
	PYTHON=$(PYTHON) node tests/browser/lens.spec.cjs

demo: ## Analyse the built-in example and open its page (Amdahl's law)
	$(PYTHON) -m specpulse amdahl --demo --open

lens: ## Write the lens page of the built-in example and open it
	$(PYTHON) -m specpulse amdahl --demo --lens --open

dogfood: ## Paint this repository's own lens plan (docs/design/lens-plan)
	$(PYTHON) -m specpulse amdahl --tasks docs/design/lens-plan --ship 0.25 --lens --open

serve: ## Serve the lens pages on localhost:8765; model calls go to Groq with GROQ_API_KEY (needs Caddy)
	mkdir -p build/lens
	$(PYTHON) -m specpulse --no-color amdahl --demo --lens --out build/lens/demo.html
	$(PYTHON) -m specpulse --no-color amdahl --tasks docs/design/lens-plan --ship 0.25 --lens \
		--out build/lens/specpulse.html
	caddy run --config .devcontainer/Caddyfile --adapter caddyfile

codespace: ## Open this branch in GitHub Codespaces: it asks for an optional model key, then serves
	@url="https://codespaces.new/$$(git remote get-url origin | sed -E 's|^.*github\.com[:/]||; s|\.git$$||')/tree/$$(git branch --show-current)"; \
		echo "$$url"; $(PYTHON) -m webbrowser "$$url" >/dev/null 2>&1 || true

openui: ## Fetch the pinned OpenUI renderer from npm and verify it (VERSION=x.y.z moves the pin)
	@$(PYTHON) scripts/openui_fetch.py $(VERSION)
