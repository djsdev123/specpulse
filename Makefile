.DEFAULT_GOAL := help
.PHONY: help setup test demo openui-pull openui-bundle

PYTHON ?= python3

help: ## List these targets
	@awk -F ':.*## ' '/^[a-z-]+:.*## / {printf "  make %-14s %s\n", $$1, $$2}' $(MAKEFILE_LIST)

setup: ## Install SpecPulse and its development tools (PYTHON picks the interpreter)
	$(PYTHON) -m pip install -e ".[dev]"

test: ## Run the tests of the amdahl command
	$(PYTHON) -m pytest tests/unit/test_core/test_amdahl.py

demo: ## Analyse the built-in example and open its page (Amdahl's law)
	$(PYTHON) -m specpulse amdahl --demo --open

openui-pull: ## Add OpenUI at vendor/openui as a git subtree, without its media folders
	@bash scripts/openui-pull.sh

openui-bundle: ## Rebuild the OpenUI renderer that the page embeds, with telemetry off
	@bash scripts/openui-bundle.sh
