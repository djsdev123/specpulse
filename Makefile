.DEFAULT_GOAL := help
.PHONY: help setup test demo openui

PYTHON ?= python3

help: ## List these targets
	@awk -F ':.*## ' '/^[a-z-]+:.*## / {printf "  make %-14s %s\n", $$1, $$2}' $(MAKEFILE_LIST)

setup: ## Install SpecPulse and its development tools (PYTHON picks the interpreter)
	$(PYTHON) -m pip install -e ".[dev]"

test: ## Run the tests of the amdahl command and of its renderer
	$(PYTHON) -m pytest tests/unit/test_core/test_amdahl.py tests/unit/test_core/test_openui_renderer.py

demo: ## Analyse the built-in example and open its page (Amdahl's law)
	$(PYTHON) -m specpulse amdahl --demo --open

openui: ## Fetch the pinned OpenUI renderer from npm and verify it (VERSION=x.y.z moves the pin)
	@$(PYTHON) scripts/openui_fetch.py $(VERSION)
