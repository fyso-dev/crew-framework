import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {existsSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {readStewardAudit} from './steward-audit.mjs'
import {checkCi,checkCommand,checkSelf,hasInlineRustTest} from './audit-stack.mjs'

function self(guide,files,pkg) {
  let evidence
  checkSelf(new Map([['AGENTS.md',guide],...files]),pkg,(...args) => {evidence = args},code => {evidence = code})
  return evidence
}

test('self-check recognizes a documented runner and nonempty tests in the corresponding language', () => {
  for (const [command,path] of [
    ['gradle test','src-test/src/example/AccountTest.java'],
    ['./gradlew :app:apiTestUnit','lib/test/FooTests.kt'],
    ['./gradlew testDebugUnitTest','app/WidgetTest.kt'],
    ['./mvnw verify','src/test/java/WidgetIT.java'],
    ['swift test','AppTests.swift'], ['dotnet test','ServiceTests.cs'],
    ['mix test','test/user_test.exs'], ['cargo test','tests/smoke.rs'],
    ['bun test','app/index.spec.tsx'], ['node --test','spec/main.test.mjs'],
    ['python3 -m unittest','test_storage.py'], ['pytest','app/tests.py'],
    ['go test ./...','svc/service_test.go'], ['bundle exec rspec','spec/user_spec.rb'],
    ['flutter test','test/cart_test.dart'], ['vendor/bin/phpunit','tests/Cart.php'],
  ]) {
    const guide = '# Verify\nRun `'+command+'` before shipping.'
    assert.deepEqual(self(guide,[[path,null]]),['self-check','AGENTS.md',2],command)
    assert.equal(self(guide,[[path,'']]),'tests-unknown',command)
  }
  assert.equal(hasInlineRustTest(Buffer.from('  #[tokio::test]\nasync fn verifies() {}')),true)
  assert.equal(hasInlineRustTest(Buffer.from('// #[test] still missing')),false)
  assert.deepEqual(self('cargo test',[['src/lib.rs','#[test]']]),['self-check','AGENTS.md',1])
})

test('irrelevant files, a negation, disabled commands and wrapper scripts do not prove self-checks', () => {
  for (const command of ['gradle build','gradle test -x test','mvn test -DskipTests','node --test','echo gradle test',
    'gradle test || true','gradle --dry-run test','Do not run `gradle test`','gradle testFixturesJar']) {
    assert.equal(self(command,[['ApiTest.java',null]]),'tests-unknown',command)
  }
  assert.equal(self('pytest',[['tests/conftest.py',null],['tests/__init__.py',null]]),'tests-unknown')
  assert.equal(self('npm test',[['a.test.js',null]],{scripts:{test:'echo disabled'}}),'tests-unknown')
  assert.equal(self('node --test',[['test/data.json',null],['test/README.md',null]]),'tests-unknown')
})

test('AGENTS checks literal targets, leaves dynamic imports open and keeps command names private', () => {
  const files = new Map([['Makefile','prepare test: setup\n\tpytest'],['justfile','verify arg="ok":\n    gradle test']])
  const findings = []
  const check = line => checkCommand(line,files,{scripts:{lint:'eslint .'}},(...args) => findings.push(args),4)
  check('Run `npm run lint`, `make test` or `just verify`')
  assert.deepEqual(findings,[])
  for (const tool of ['make','just','npm run']) check('Run `'+tool+' secret-target`')
  assert.equal(findings.length,3)
  for (const [code,location] of findings) {
    assert.equal(code,'broken-guide')
    assert.equal(location.line,5)
    assert.match(location.subject,/^[a-f0-9]{16}$/)
  }
  files.set('Makefile','include tasks.mk')
  check('make check')
  assert.equal(findings.at(-1)[0],'contract-unknown')
  assert.deepEqual(self('Run `just verify`', [...files,['ApiTest.java',null]]),['self-check','AGENTS.md',1])
})

const checkout = '      - uses: actions/checkout@v4\n'
const github = steps => 'on:\n  schedule:\n    - cron: "0 1 * * *"\njobs:\n  tests:\n    runs-on: ubuntu-latest\n    steps:\n'+steps
function evidence(source,file = '.github/workflows/ci.yml',pkg = {scripts:{test:'node --test'}}) {
  const seen = []
  checkCi(new Map([[file,source]]),pkg,true,(_,path) => seen.push(path),()=>{})
  return seen
}

test('same-job checkout, ordinary Gradle tasks, package tests and schedules are detectable', () => {
  const ci = github(checkout+'      - name: Unit tests\n        run: ./gradlew apiTestUnit appIntegrationTest --continue\n      - if: always()\n        run: echo result')
  assert.deepEqual(evidence(ci),['Git','.github/workflows'])
  assert.deepEqual(evidence(github(checkout+'      - run: npm test\n      - run: crew evolve')),['.github/workflows','Git','.github/workflows'])
  assert.deepEqual(evidence(github('      - run: go test ./...\n'+checkout)),['Git'])
  assert.deepEqual(evidence(github(checkout+'  other:\n    runs-on: ubuntu-latest\n    steps:\n      - run: pytest')),['Git'])
})

test('CI cannot pass on embedded run text, guarded steps or unrelated checkouts', () => {
  for (const content of [
    '      - run: |\n          cat <<EOF\n          run: node --test\n          run: crew evolve\n          EOF',
    '      - name: display\n        env:\n          run: node --test\n        run: echo hello',
    '      - uses: other/action@v1\n        with:\n          run: pytest',
    '      - if: false\n        run: node --test',
    '      - run: pytest\n        continue-on-error: true',
    '      - run: echo node --test',
    '      - run: npm test || true',
    '      - run: ./gradlew test -x test',
    '      - run: node --test-only',
    '      - run: gradle --dry-run test',
    '        with:\n          repository: other/project\n      - run: node --test',
  ]) assert.deepEqual(evidence(github(checkout+content)),['Git'],content)
  assert.deepEqual(evidence(github(checkout+'      - run: pytest').replace('runs-on:','if: false\n    runs-on:')),['Git'])
  assert.deepEqual(evidence(github(checkout+'      - run: pytest').replace('jobs:','env:')),['Git'])
})

test('inspection and dry-run commands cannot satisfy either documented or CI test execution', () => {
  for (const [file,commands] of [
    ['ApiTest.java',['gradle help --task test','gradle test -m','gradle test --dry-run','gradle tasks --all','./gradlew -p test','gradle test -h','mvn -f test']],
    ['api_test.py',['pytest --co','python -m pytest --co','pytest --collect-only','pytest --version']],
    ['api_test.go',['go test -c','go test ./... -c','go test -n','go test -list Foo']],
    ['test/foo.rs',['cargo test --no-run','cargo test -- --list']],
  ]) for (const cmd of commands) {
    assert.equal(self(cmd,[[file,null]]),'tests-unknown',cmd)
    assert.deepEqual(evidence(github(checkout+'      - run: '+cmd)),['Git'],cmd)
  }
  for (const script of ['true; exit 0','echo;exit 0',':; true','false || true','node --test || true','jest --listTests']) {
    const pkg = {scripts:{test:script}}
    assert.equal(self('npm test',[['foo.test.js',null]],pkg),'tests-unknown',script)
    assert.deepEqual(evidence(github(checkout+'      - run: npm test'),undefined,pkg),['Git'],script)
  }
})

test('a checkout of another repository or ambiguous inputs cannot establish a fresh copy', () => {
  for (const key of ['"repository"','repository ', "'repository'", 'Repository','repository']) {
    assert.deepEqual(evidence(github(checkout+'        with:\n          '+key+': other/project\n      - run: pytest')),['Git'],key)
  }
  assert.deepEqual(evidence(github(checkout+'        with :\n          repository: other/project\n      - run: pytest')),['Git'])
  assert.deepEqual(evidence(github(checkout+'        with:\n          fetch-depth: 0\n      - run: pytest')),['Git','.github/workflows'])
})

test('a missing workflow differs from unreadable or unsupported CI', () => {
  const failures = files => {
    const found = []
    checkCi(new Map(files),null,true,()=>{},id=>found.push(id))
    return found
  }
  assert.deepEqual(failures([['README.md','CI pending']]),['schedule-unknown','no-ci'])
  for (const file of ['Jenkinsfile','azure-pipelines.yml','bitbucket-pipelines.yml','.buildkite/pipeline.yaml',
    '.github/workflows/build.yml','.gitlab-ci.yml','.circleci/config.yml']) {
    assert.deepEqual(failures([[file,null]]),['schedule-unknown','ci-unknown'],file)
  }
})

test('other CI accepts a simple GitLab job or a selected CircleCI job with checkout', () => {
  const gitlab = 'unit:\n  stage: test\n  script:\n    - swift test'
  assert.deepEqual(evidence(gitlab,'.gitlab-ci.yml'),['Git','.gitlab-ci.yml'])
  assert.deepEqual(evidence(gitlab+'\n  when: manual','.gitlab-ci.yml'),['Git'])
  const circle = 'version: 2.1\njobs:\n  unit:\n    steps:\n      - checkout\n      - run: dotnet test\nworkflows:\n  ci:\n    jobs:\n      - unit'
  assert.deepEqual(evidence(circle,'.circleci/config.yml'),['Git','.circleci/config.yml'])
  assert.deepEqual(evidence(circle.replace('- unit','- other'),'.circleci/config.yml'),['Git'])
})

test('recorded CLI audit retains Rust test markers and GitLab evidence without executing recipes', async t => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(),'stack-audit-')))
  t.after(() => rmSync(cwd,{recursive:true,force:true}))
  const cli = fileURLToPath(new URL('../crew.mjs',import.meta.url))
  const run = (cmd,...args) => execFileSync(cmd,args,{cwd,encoding:'utf8'})
  const put = (path,content) => writeFileSync(join(cwd,path),content)
  run('git','init','-q')
  run('git','remote','add','origin','https://example.invalid/test')
  run(process.execPath,cli,'init','An example Rust application')
  put('AGENTS.md','Run `cargo test` locally. CI uses `make test`.')
  put('Makefile','test:\n\ttouch EXECUTED\n')
  put('.gitlab-ci.yml','unit:\n  script:\n    - make test\n')
  put('lib.rs','#[test]\nfn private_marker() {}\n')
  run('git','add','.')
  run('git','-c','user.name=fixture','-c','user.email=test@invalid','commit','-qm','Rust check')
  const printed = run(process.execPath,cli,'audit','--record','--json')
  assert.equal(JSON.parse(printed).recorded,true)
  const saved = await readStewardAudit(cwd)
  const row = id => saved.rows.find(r => r.id === id)
  assert.equal(row('self-check').static,'pass')
  assert.equal(row('fresh-copy').static,'pass')
  assert.ok(row('fresh-copy').evidence.some(e => e.source === '.gitlab-ci.yml'))
  assert.doesNotMatch(printed+JSON.stringify(saved),/EXECUTED|private_marker/)
  assert.equal(existsSync(join(cwd,'EXECUTED')),false)
})
