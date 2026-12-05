# ParikshaHub - convenience targets. Live fault scenarios use Node on the Compose host.
COMPOSE ?= docker compose
.DEFAULT_GOAL := help

help: ## list targets
	@grep -E '^[a-zA-Z_-]+:.*?## ' $(MAKEFILE_LIST) | awk 'BEGIN{FS=":.*?## "}{printf "  \033[1m%-14s\033[0m %s\n", $$1, $$2}'

up: ## build and start the whole platform (data stores, broker, services, workers, simulators) + demo data
	$(COMPOSE) up -d --build
	@echo "\nopen http://localhost:8080   (demo logins: README.md)   RabbitMQ: http://localhost:15672 (ph/ph)"

down: ## stop everything (keeps data)
	$(COMPOSE) down

reset: ## stop everything and delete all data volumes
	$(COMPOSE) down -v

ps: ## show component status
	$(COMPOSE) ps --format 'table {{.Name}}\t{{.Status}}'

logs: ## tail logs: make logs s=payments
	$(COMPOSE) logs -f --tail=100 $(s)

test: ## unit + property + integration tests (inside the compose network)
	$(COMPOSE) --profile tools run --rm --build tests

test-unit: ## unit + property tests only
	$(COMPOSE) --profile tools run --rm --build tests npx vitest run --project unit --project property

scenarios: ## run all registered scenarios from the Compose host (requires npm ci)
	SCENARIO_PROCESS_CONTROL=compose npm run scenario -- run all --seed $(or $(seed),1) --scale $(or $(scale),small)

scenario: ## run one scenario: make scenario n=4 seed=7 scale=medium
ifneq ($(filter 17 20,$(n)),)
	SCENARIO_PROCESS_CONTROL=compose npm run scenario -- run $(n) --seed $(or $(seed),1) --scale $(or $(scale),small)
else
	$(COMPOSE) --profile tools run --rm --build scenario run $(n) --seed $(or $(seed),1) --scale $(or $(scale),small)
endif

scenario-tests: ## run the live Vitest scenarios from the Compose host (requires npm ci)
	SCENARIO_PROCESS_CONTROL=compose npm run test:scenarios

loadtest: ## result-lookup load test: make loadtest exam=<id> (a published exam, e.g. the one scenario 12 leaves) | make loadtest build=1000 (builds a fixture) [target=lookup|gateway|edge] [args="--rates 100,400,800"]
	$(COMPOSE) --profile tools run --rm --build loadtest $(if $(exam),--exam $(exam),--build $(or $(build),1000)) --target $(or $(target),lookup) $(args)

scale: ## scale a worker: make scale w=cards-worker n=3
	$(COMPOSE) up -d --no-recreate --scale $(w)=$(n) $(w)

kill: ## SIGKILL a component (it restarts by itself): make kill c=cards-worker
	$(COMPOSE) kill -s SIGKILL $(c)

restart: ## restart a component: make restart c=payments
	$(COMPOSE) restart $(c)

stop: ## stop one component and watch the rest cope: make stop c=scoring
	$(COMPOSE) stop $(c)

start: ## start a stopped component
	$(COMPOSE) start $(c)

typecheck: ## type-check the backend and the web app
	npx tsc --noEmit -p tsconfig.json && npm run build -w web >/dev/null && echo ok

docs: ## regenerate generated documentation (events catalogue, OpenAPI)
	npm run docs:events && npm run docs:openapi

.PHONY: help up down reset ps logs test test-unit scenarios scenario scenario-tests loadtest scale kill restart stop start typecheck docs
