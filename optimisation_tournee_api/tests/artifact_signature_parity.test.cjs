const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')

const { __testables } = require('../sales_learning_candidate_service')

// La promotion verifie que Flask a recharge les bons fichiers en comparant
// build_artifacts_content_signature (api_ia.py) a buildLoadedArtifactsSignature (Node).
// Les deux doivent produire la meme valeur, sinon toute promotion reelle echoue.
// On extrait la fonction Python par AST : importer api_ia charge les modeles et la DB.
const PYTHON_EXTRACT = `
import ast, hashlib, json, sys
from pathlib import Path
source = Path(sys.argv[1]).read_text(encoding='utf8')
wanted = []
for node in ast.parse(source).body:
    if isinstance(node, ast.Assign) and any(getattr(t, 'id', None) == 'LOADED_ARTIFACT_FILES' for t in node.targets):
        wanted.append(node)
    if isinstance(node, ast.FunctionDef) and node.name == 'build_artifacts_content_signature':
        wanted.append(node)
namespace = {'hashlib': hashlib, 'Path': Path, 'BASE_DIR': Path(sys.argv[2])}
exec(compile(ast.Module(body=wanted, type_ignores=[]), 'api_ia', 'exec'), namespace)
print(json.dumps({
    'files': namespace['LOADED_ARTIFACT_FILES'],
    'signature': namespace['build_artifacts_content_signature'](sys.argv[2]),
}))
`

const pythonCommand = process.env.PYTHON_COMMAND || 'python'
const pythonAvailable = spawnSync(pythonCommand, ['--version']).status === 0

function runPythonSignature(baseDir) {
  const result = spawnSync(pythonCommand, [
    '-c',
    PYTHON_EXTRACT,
    path.join(__dirname, '..', 'api_ia.py'),
    baseDir
  ], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  return JSON.parse(result.stdout)
}

test('Flask and Node compute the same loaded-artifacts signature', { skip: !pythonAvailable && 'python indisponible' }, () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-signature-parity-'))
  // Un fichier manquant (affectation) doit aussi etre signe a l'identique.
  for (const fileName of __testables.LOADED_ARTIFACT_FILES.filter(name => name !== 'modele_nomadis_affectation.pkl')) {
    fs.writeFileSync(path.join(baseDir, fileName), Buffer.from(`binary\u0000${fileName}é`, 'utf8'))
  }

  const python = runPythonSignature(baseDir)

  assert.deepEqual(python.files, __testables.LOADED_ARTIFACT_FILES)
  assert.equal(python.signature, __testables.buildLoadedArtifactsSignature(baseDir))

  fs.writeFileSync(path.join(baseDir, 'modele_nomadis_achat.pkl'), 'changed', 'utf8')
  assert.notEqual(runPythonSignature(baseDir).signature, python.signature)
  assert.equal(runPythonSignature(baseDir).signature, __testables.buildLoadedArtifactsSignature(baseDir))
})
