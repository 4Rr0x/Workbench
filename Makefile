.DEFAULT_GOAL := help
.NOTPARALLEL:

SHELL := /bin/sh

.PHONY: help install install-desktop start stop restart update upgrade status logs logs-follow rollback desktop open \
	dev build check typecheck test test-unit test-integration test-security test-e2e test-runtime verify

define RESOLVE_ANVI_BENCH
if [ -n "$${ANVI_BENCH:-}" ]; then \
	_cli="$$ANVI_BENCH"; \
elif _found=$$(command -v anvi-bench 2>/dev/null); then \
	_cli="$$_found"; \
elif [ -x "$${WORKBENCH_BIN_DIR:-$$HOME/.local/bin}/anvi-bench" ]; then \
	_cli="$${WORKBENCH_BIN_DIR:-$$HOME/.local/bin}/anvi-bench"; \
else \
	_cli="./scripts/workbench/anvi-bench"; \
fi
endef

define RUN_PNPM_GUI
@if [ "$$(uname -s)" = Linux ] && [ -z "$${DISPLAY:-}$${WAYLAND_DISPLAY:-}" ] && command -v xvfb-run >/dev/null 2>&1; then \
	env -u WORKBENCH_UNSAFE_LOCAL_NO_AUTH xvfb-run -a corepack pnpm $(1); \
else \
	env -u WORKBENCH_UNSAFE_LOCAL_NO_AUTH corepack pnpm $(1); \
fi
endef

# ==============================================================================
# User Operations (delegate directly to canonical scripts/anvi-bench)
# ==============================================================================

help:
	@. ./scripts/workbench/lib.sh && wb_ui_print_help makefile

install:
	@exec /bin/sh ./scripts/workbench/install.sh --service

install-desktop:
	@exec /bin/sh ./scripts/workbench/install.sh --desktop

start:
	@$(RESOLVE_ANVI_BENCH) && exec "$$_cli" start

stop:
	@$(RESOLVE_ANVI_BENCH) && exec "$$_cli" stop

restart:
	@$(RESOLVE_ANVI_BENCH) && exec "$$_cli" restart

update:
	@$(RESOLVE_ANVI_BENCH) && exec "$$_cli" update --no-restart

upgrade:
	@$(RESOLVE_ANVI_BENCH) && exec "$$_cli" update --restart

status:
	@$(RESOLVE_ANVI_BENCH) && exec "$$_cli" status

logs:
	@$(RESOLVE_ANVI_BENCH) && exec "$$_cli" logs

logs-follow:
	@$(RESOLVE_ANVI_BENCH) && exec "$$_cli" logs --follow

rollback:
	@$(RESOLVE_ANVI_BENCH) && exec "$$_cli" rollback

desktop:
	@$(RESOLVE_ANVI_BENCH) && exec "$$_cli" desktop

open:
	@$(RESOLVE_ANVI_BENCH) && exec "$$_cli" open

# ==============================================================================
# Development & Validation Operations
# ==============================================================================

dev:
	@. ./scripts/workbench/lib.sh && wb_ui_msg INFO "Starting development server (corepack pnpm dev)..."
	@corepack pnpm dev

build:
	@. ./scripts/workbench/lib.sh && wb_ui_msg INFO "Building production server, supervisor, and web bundles..."
	@corepack pnpm build

typecheck:
	@. ./scripts/workbench/lib.sh && wb_ui_msg INFO "Running workspace TypeScript typecheck..."
	@corepack pnpm typecheck

check:
	@. ./scripts/workbench/lib.sh && wb_ui_msg INFO "Running server invariant, parser, i18n, and path-guard checks..."
	@env -u WORKBENCH_UNSAFE_LOCAL_NO_AUTH corepack pnpm check

test:
	@. ./scripts/workbench/lib.sh && wb_ui_msg INFO "Running workspace test suites (corepack pnpm test)..."
	$(call RUN_PNPM_GUI,test)

test-unit:
	@. ./scripts/workbench/lib.sh && wb_ui_msg INFO "Running unit test suites across all workspace packages..."
	@env -u WORKBENCH_UNSAFE_LOCAL_NO_AUTH corepack pnpm test:unit

test-integration:
	@. ./scripts/workbench/lib.sh && wb_ui_msg INFO "Running integration test suites..."
	@env -u WORKBENCH_UNSAFE_LOCAL_NO_AUTH corepack pnpm test:integration

test-security:
	@. ./scripts/workbench/lib.sh && wb_ui_msg INFO "Running server and desktop security test suites..."
	$(call RUN_PNPM_GUI,test:security)

test-e2e:
	@. ./scripts/workbench/lib.sh && wb_ui_msg INFO "Running Web Playwright and Desktop Electron E2E suites..."
	$(call RUN_PNPM_GUI,test:e2e)

test-runtime:
	@. ./scripts/workbench/lib.sh && wb_ui_msg INFO "Running runtime lifecycle test suites..."
	$(call RUN_PNPM_GUI,test:runtime)

# Executes local Tier-1 verification only: privacy gate, doc link checks, TypeScript typecheck,
# server static/protocol checks, all workspace unit suites, and shell release-staging tests.
# Not equivalent to full cross-platform Windows/macOS, Electron E2E, or Android CI jobs.
verify:
	@. ./scripts/workbench/lib.sh && wb_ui_heading "Workbench | Local Tier-1 Verification" && \
		wb_ui_msg INFO "Scope: privacy gate, doc links, typecheck, invariant checks, unit suites, and shell staging tests (subset of full CI)."
	node .github/scripts/privacy-gate.mjs all
	node scripts/check-doc-links.mjs
	corepack pnpm typecheck
	env -u WORKBENCH_UNSAFE_LOCAL_NO_AUTH corepack pnpm check
	env -u WORKBENCH_UNSAFE_LOCAL_NO_AUTH corepack pnpm test:unit
	corepack pnpm test:staging:shell
	@. ./scripts/workbench/lib.sh && wb_ui_msg SUCCESS "Local Tier-1 verification passed."
