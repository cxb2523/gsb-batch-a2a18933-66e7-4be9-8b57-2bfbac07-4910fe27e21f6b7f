"""Bundle the actual GLSL files into one offline, dependency-free HTML viewer.

Standard library only: the DEFAULT parameter dict is read from render.py's
source via ast, so this script also runs on machines without moderngl/GPU.
"""
from pathlib import Path
import ast,json

ROOT=Path(__file__).resolve().parent

def viewer_parameters():
    tree=ast.parse((ROOT/'render.py').read_text(encoding='utf-8'))
    for node in tree.body:
        if isinstance(node,ast.Assign) and any(isinstance(t,ast.Name) and t.id=='DEFAULT' for t in node.targets):
            return ast.literal_eval(node.value)
    raise RuntimeError('DEFAULT parameters not found in render.py')

shaders={name:(ROOT/'shaders'/f'{name}.frag').read_text(encoding='utf-8') for name in ['geometry','emission','blur','composite']}
html=(ROOT/'viewer_template.html').read_text(encoding='utf-8').replace('/*__SHADERS__*/',json.dumps(shaders,ensure_ascii=False)).replace('/*__PARAMETERS__*/',json.dumps(viewer_parameters()))
(ROOT/'output').mkdir(exist_ok=True)
(ROOT/'output/black_hole_live.html').write_text(html,encoding='utf-8')
print(ROOT/'output/black_hole_live.html')
