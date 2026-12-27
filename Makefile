.DEFAULT_GOAL := help
SEEDS ?= 100
KILLS ?= 50
USERS ?= 2 10 50
# Falls back to npx, because a global npm install isn't always on the PATH.
PNPM := $(shell command -v pnpm 2>/dev/null || echo npx --yes pnpm@12.31.0)

help: ## List the commands
	@grep -E '^[a-z-]+:.*##' $(MAKEFILE_LIST) | awk -F ':.*## ' '{printf "  make %-14s %s\n", $$1, $$2}'

setup: .env ## Install packages, the test browser and the containers
	@node -e "if (parseInt(process.versions.node) < 24) { console.error('Node 24 or newer is needed. This is ' + process.version); process.exit(1) }"
	@docker info >/dev/null 2>&1 || { echo "Docker isn't running. Open Docker Desktop, then run this again."; exit 1; }
	$(PNPM) install --frozen-lockfile
	@[ -n "$$CHROME_PATH" ] || $(PNPM) exec playwright install chromium
	docker pull -q node:26-slim
	docker compose up -d --wait

.env:
	@node -e "const f=require('fs');f.writeFileSync('.env',f.readFileSync('.env.example','utf8').replace('SESSION_SECRET=','SESSION_SECRET='+require('crypto').randomBytes(32).toString('hex')))"
	@echo "Created .env with a new SESSION_SECRET"

build:
	@[ -d node_modules ] || { echo "Run make setup first."; exit 1; }
	$(PNPM) build

verify: build ## Every fast check: format, lint, types, unit, 5 merge seeds, attacks, browsers
	$(PNPM) format:check
	$(PNPM) lint
	$(PNPM) types
	$(PNPM) test
	node tests/converge/main.ts --seeds 5
	node tests/attack/main.ts
	$(PNPM) exec playwright test

converge: ## Merge test: make converge SEEDS=100
	node tests/converge/main.ts --seeds $(SEEDS) --out docs/results/converge.json

crash-test: ## Kill the server while people type, 50 times
	node tests/crash/main.ts --kills $(KILLS) --out docs/results/crash.json

attack: ## Try every attack on the query sandbox
	node tests/attack/main.ts --out docs/results/attack.json

load: ## Latency test: make load USERS=50, or 2, 10 and 50 without USERS
	node tests/load/main.ts $(USERS) $(if $(filter 3,$(words $(USERS))),--out docs/results/load.json)

demo: build ## Start everything and open two windows
	docker compose up -d --wait
	node --env-file=.env scripts/demo.ts

release-check: ## Test a fresh clone, the README numbers and note, and scan for secrets
	node scripts/release-check.ts

clean-data: ## List downloaded and rebuilt data, then delete it. Asks first
	node scripts/clean-data.ts

.PHONY: help setup build verify converge crash-test attack load demo release-check clean-data
