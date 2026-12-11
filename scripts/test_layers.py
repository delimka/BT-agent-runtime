"""Package layers: agent_handoff -> verification -> runtime_common. Imports never point back up."""

import ast
from pathlib import Path
import unittest

SCRIPTS = Path(__file__).resolve().parent
# Package -> packages it may not import.
FORBIDDEN = {'runtime_common': {'agent_handoff', 'verification'}, 'verification': {'agent_handoff'}}


def imported_packages(path):
    found = set()
    for node in ast.walk(ast.parse(path.read_text(encoding='utf-8'))):
        if isinstance(node, ast.Import):
            found.update(alias.name.split('.')[0] for alias in node.names)
        elif isinstance(node, ast.ImportFrom):
            if node.level > 1:
                found.add('<relative import outside the package>')
            elif node.level == 0:
                found.add(node.module.split('.')[0])
    return found


class LayerTests(unittest.TestCase):
    def test_lower_layers_do_not_import_higher_ones(self):
        for package, forbidden in FORBIDDEN.items():
            for path in sorted((SCRIPTS / package).glob('*.py')):
                with self.subTest(module=package + '/' + path.name):
                    imports = imported_packages(path)
                    self.assertFalse(imports & (forbidden | {'<relative import outside the package>'}), imports)


if __name__ == '__main__':
    unittest.main()
