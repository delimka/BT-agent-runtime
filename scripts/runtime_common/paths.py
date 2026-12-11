"""Path containment checks."""


def inside(path, root):
    """True if `path` is `root` or below it. Resolve both first when links matter."""
    return path.is_relative_to(root)
