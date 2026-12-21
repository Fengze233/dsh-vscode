"""按实际构建文件核验 VSIX，并拦截开发目录、缓存和未列出的文件。"""
import json
import sys
from pathlib import Path
from zipfile import ZipFile

with ZipFile(sys.argv[1] if len(sys.argv) > 1 else "dsh-vscode.vsix") as archive:
    expected = {
        "extension.vsixmanifest", "[Content_Types].xml", "extension/package.json",
        "extension/readme.md", "extension/LICENSE.txt", "extension/changelog.md",
        "extension/out/extension.js", "extension/out/uninstall.js",
        "extension/out/bridge-client/package.json", "extension/out/bridge-client/lib/index.js",
        "extension/out/bridge-client/lib/client.js",
    }
    for pattern in ("package.nls*.json", "l10n/bundle.l10n*.json", "assets/*.png",
                    "assets/*.svg", "docs/screenshots/*.png", "docs/screenshots/*.jpg"):
        expected.update("extension/" + p.as_posix() for p in Path(".").glob(pattern))
    actual = set(archive.namelist())
    if len(actual) != len(archive.namelist()) or actual != expected or archive.testzip():
        sys.exit(f"安装包内容异常，差异文件 {sorted(actual ^ expected)}")
    source = json.loads(Path("package.json").read_text(encoding="utf-8"))
    for name in ("extension/package.json", "extension/out/bridge-client/package.json"):
        if json.loads(archive.read(name))["version"] != source["version"]:
            sys.exit(f"版本不符 {name}")
    for name in actual:
        if name.startswith("extension/out/") and archive.read(name) != Path(name[10:]).read_bytes():
            sys.exit(f"构建产物不符 {name}")
    print(f"VSIX {source['version']}，已核对 {len(actual)} 个文件")
