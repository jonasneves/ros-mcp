from pathlib import Path

import yaml

_ROBOTS_DIR = Path(__file__).resolve().parent.parent / "robots"


def get_verified_robot_spec_util(name: str) -> dict:
    """Load a robot spec, returning ``{name: {type, prompts}}``.

    The name must be one of the bundled specs: joined to the directory unchecked, a name
    like ``../../x`` would read any YAML file on the host.
    """
    name = name.replace(" ", "_")
    if name not in get_verified_robots_list_util().get("robots", []):
        raise FileNotFoundError(f"No robot spec named '{name}'")
    config = yaml.safe_load((_ROBOTS_DIR / f"{name}.yaml").read_text()) or {}

    for field in ("type", "prompts"):
        if not config.get(field):
            raise ValueError(f"Robot '{name}' is missing required field: {field}")

    return {name: {"type": config["type"], "prompts": config["prompts"]}}


def get_verified_robots_list_util() -> dict:
    """Return available robot spec names from the robots/ directory."""
    if not _ROBOTS_DIR.exists():
        return {"error": f"Robot specifications directory not found: {_ROBOTS_DIR}"}

    yaml_files = list(_ROBOTS_DIR.glob("*.yaml"))
    if not yaml_files:
        return {"error": "No robot specification files found"}

    robot_names = sorted(f.stem for f in yaml_files if not f.stem.startswith("_"))
    return {"robots": robot_names, "count": len(robot_names)}
