# Platforms

One folder per platform Berthward is packaged for. The image is the same
everywhere; what differs is how a platform installs it.

| Folder | What is in it |
|---|---|
| `unraid/` | `template.xml`, the Community Applications template |
| `homeassistant/` | The Home Assistant app: `config.yaml`, its option names, documentation and icon |

Planned: TrueNAS and plain Docker (a compose file).

What the running container does differently on each platform is not here but
in the image, in `rootfs/usr/local/share/berthward/platforms/<name>/`:

| File | What it is |
|---|---|
| `profile.env` | The platform's name as the shared code words it. Optional `PLATFORM_REQUEST_PREVIEW`: a program that reads a command on standard input and prints what it would change; the bridge shows that above the permission request |
| `settings.json` | The platform's allow, deny and ask entries, joined with the common `settings.json` at start |
| `claude-md/` | The platform's sections of `CLAUDE.md`; `{{name}}` in the shared `base.md` stands for `claude-md/<name>.md` |
| `scan.sh`, `snippets/` | What is printed under "Detected Environment" |
| `task-examples/` | The example tasks a new install starts with |

`BERTHWARD_PLATFORM` names the profile. Without it the container uses
`homeassistant` when the Supervisor's token is there and `unraid` when not.
A profile may also have a `start.sh`, which the start script runs first: it
turns the platform's own way of handing over settings and storage into the
variables and paths used everywhere else.

## Home Assistant: how the app reaches a user

`repository.yaml` at the top of this repository makes it an app repository:
a user adds `https://github.com/thecode/berthward` to the app store, and the
Supervisor finds the app by its `config.yaml` in `platforms/homeassistant/`.
The documentation tab shows `DOCS.md` from the same folder.

The Supervisor does not build the app. It pulls `ghcr.io/thecode/berthward`
with `version` from `config.yaml` as the tag, so that image has to exist:

- **A release sets `version` to its own number**, in the commit that is
  tagged. The publish workflow refuses a tag whose number is not the one in
  `config.yaml`.
- The Supervisor reads `main`. Between the merge that raises `version` and
  the end of the tag's build, the store offers a version whose image is not
  there yet, and an install or update fails with "image not found". Tag right
  after the merge.
- Users are offered the update when `version` on `main` changes, so do not
  raise it without releasing.

To try a build that is not released, copy the repository into a test
instance's local apps folder with `platforms/homeassistant/config.yaml` moved
to its top and the `image` line removed; the Supervisor then builds the image
from the `Dockerfile`.

## Unraid: where Community Applications reads the template

Community Applications does not read this repository. It reads
[thecode/unraid-docker-templates](https://github.com/thecode/unraid-docker-templates),
where the template is published as `templates/berthward.xml`. The file here is
the source, and its `TemplateURL` already names the published copy.

The copy is made by the `template` job of the publish workflow:

- **On a release**, after the image is pushed, so a new template field reaches
  Community Applications together with the image that understands it.
- **By hand**, for a change of wording that should not wait: Actions → *Build
  and push Docker image* → **Run workflow**, with the template box ticked. It
  copies the file from `main`.

The job pushes with a deploy key of the templates repository, kept here as the
secret `TEMPLATES_DEPLOY_KEY`. Do not edit the published copy by hand: the
next release overwrites it.
