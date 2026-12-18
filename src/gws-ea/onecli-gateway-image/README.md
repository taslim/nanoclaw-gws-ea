# GWS-EA's OneCLI gateway image

Each GWS-EA assistant runs its own OneCLI gateway from the wrapper image built
here. `src/gws-ea/onecli.ts` builds and verifies it, and `rules.sh` holds the
firewall rules and their rationale.

## Egress isolation

When several assistants run on one machine (the gws-ea deployment), each
assistant's OneCLI gateway runs a wrapper image that installs an egress firewall
in the gateway's own network namespace before the gateway starts. The gateway's
outbound traffic is allowed to the public internet and to its own instance's
Postgres, and is rejected to every private, loopback, and link-local address —
including its own OneCLI app admin API, any peer instance's containers or
host-published ports, the host loopback (`192.168.65.254` on Docker Desktop),
the LAN, and cloud metadata (`169.254.0.0/16`). This closes the path by which a
misled agent could otherwise reach its own or a peer's OneCLI control plane
through the gateway. Provisioning verifies the boundary through the gateway and
refuses to start (spawning no agent) if any probe fails.

**Operator limitation:** because private ranges are blocked, an assistant cannot
reach a local or LAN service — a local Ollama endpoint, a NAS, or another service
on the operator's machine. gws-ea assistants target cloud model providers and
cloud services reached over public egress; local/LAN reach from inside the agent
sandbox is outside gws-ea's egress identity.

## Gateway version

GWS-EA pins its own OneCLI gateway in `src/gws-ea/versions.json`, independently
of the `add-onecli` skill's pin. Both currently use `1.45.0`. The wrapper test
checks that the GWS-EA pin keeps pace with the skill.

On the supported `1.42.0` to `1.45.0` upgrade, the host stops the assistant
and OneCLI writers and saves an owner-only Postgres dump in the same snapshot
as the assistant's state. It verifies the dump's size, SHA-256 and instance
identity before a restore. The new app must report a successful conversion
and serve explicit grants during the same boot before the assistant starts.
Rolling back across the conversion restores the old database, even when the
assistant keeps its current messages and memory.

Main receives the model and the seven standard Google credentials. Explicit
operator grants survive reconciliation. OneCLI can hold two tokens for
`www.googleapis.com`, so a Calendar helper gets `google-calendar-only`
without the Drive scope carried by Main's `google-calendar` token. The host
revokes the wider grant, reads it back and requires the gateway to confirm
cache invalidation before committing a narrower capability selection.
This cannot recall requests already in flight. Principal-added apps keep
their credentials on the host.

GWS-EA manages credentials and grants through the REST API
(`src/gws-ea/onecli-admin.ts`). The 1.42 upgrade also inspects PostgreSQL
policies read-only with both OneCLI services stopped, then backs up the
database before booting 1.45. The pin moves only after the live
`onecli-admin.contract.test.ts` passes against the new version.
Instance provisioning builds and starts the gateway itself. Its generated,
instance-owned runtime is re-verified by Compose's own config hash plus the
wrapper's provenance label, the owner labels and the isolated network topology,
and the isolation probe runs whenever a service is created or recreated, before
a real provider credential is accepted, so GWS-EA instances never follow the
`add-onecli` upgrade guide.
