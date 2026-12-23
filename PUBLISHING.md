# Publishing to PyPI

Once published, anyone can run:

```bash
pip install pin-reaper
```

> **Why not `pip install pinscrape`?** The name `pinscrape` is already taken on PyPI by an unrelated project
> (iamatulsingh/pinscrape). The distribution is therefore named **`pin-reaper`**; the import name stays
> `import pinscrape` and the command stays `pinscrape`.

## One-time setup (about 5 minutes, done by you)

You need a PyPI account. No API token has to be stored anywhere: the repo ships a GitHub Actions workflow
(`.github/workflows/publish.yml`) that publishes with **Trusted Publishing** (OIDC).

1. Create an account at <https://pypi.org/account/register/> and verify the email address.
2. Enable two-factor authentication (PyPI requires it for publishing): <https://pypi.org/manage/account/two-factor/>.
3. Add a **pending trusted publisher** at <https://pypi.org/manage/account/publishing/> with exactly:

   | Field | Value |
   | --- | --- |
   | PyPI Project Name | `pin-reaper` |
   | Owner | `4xrose` |
   | Repository name | `pin_reaper` |
   | Workflow name | `publish.yml` |
   | Environment name | `pypi` |

4. On GitHub, open <https://github.com/4xrose/pin_reaper/settings/environments> and create an environment
   named `pypi` (no secrets needed; it can be left unrestricted).

## Publishing a release

1. Check that `version` in `pyproject.toml` is what you want (e.g. `0.2.0`).
2. Create a GitHub Release for a new tag, e.g. `v0.2.0`:
   <https://github.com/4xrose/pin_reaper/releases/new> → tag `v0.2.0` → Publish release.
3. The **publish** workflow runs automatically: tests → build wheel + sdist → install check → upload to PyPI.
   Watch it at <https://github.com/4xrose/pin_reaper/actions>.
4. After it finishes, verify:

   ```bash
   pip install pin-reaper
   python -c "import pinscrape; print(pinscrape.__version__)"
   pinscrape --help
   ```

   The page <https://pypi.org/project/pin-reaper/> becomes public within a few minutes.

Every later release is just: bump `version`, publish a new GitHub Release.

## Alternative: publish by hand with an API token

Use this if you prefer not to use GitHub Actions.

1. Create a token at <https://pypi.org/manage/account/token/> (scope: "Project: pin-reaper" once it exists,
   or an account token for the first upload).
2. From the repo root:

   ```bash
   pip install build twine
   python -m build
   python -m twine check dist/*
   python -m twine upload dist/*          # username: __token__   password: your token
   ```

   Or with environment variables so the token is not on the command line:

   ```bash
   # PowerShell
   $env:TWINE_USERNAME = "__token__"
   $env:TWINE_PASSWORD = "pypi-..."
   python -m twine upload dist/*
   ```

Store the token in `~/.pypirc` or a password manager; never commit it.

## Build locally without publishing

```bash
pip install build
python -m build
# dist/pin_reaper-0.2.0-py3-none-any.whl
# dist/pin_reaper-0.2.0.tar.gz
```

## Installing straight from GitHub (works before PyPI)

Anyone can already install the latest `main` without a PyPI release:

```bash
pip install "git+https://github.com/4xrose/pin_reaper.git"
```

## Checklist before each release

- [ ] `version` bumped in `pyproject.toml` (and `pinscrape/server.py`'s `__version__`)
- [ ] `python -m unittest discover -s tests` passes
- [ ] `CHANGELOG`-style notes in the GitHub Release description
