import { isWithinRoot, canonicalPath } from '../graph/paths.js';
import type { Graph } from "graphology";
import path from "node:path";
import { readFileSync, existsSync, readdirSync } from "node:fs";
import type { DeadSymbol, ExclusionContext, ExclusionStats } from "./types.js";
import { isExcludedFromOrphanReporting } from "../core/exclusions.js";

/**
 * ── DIAGNOSTIC INSTRUMENTATION (deadcode-diagnosis) ──
 *
 * Temporary funnel counter for diagnosing why dead-code detection returns
 * zero on some large repos (see deadcode-diagnosis branch). Gated behind
 * DEPWIRE_DEBUG_FUNNEL=1 (or the `debug` param) so it never runs in normal
 * production paths. DO NOT remove without re-running the diagnosis — this
 * is the only instrument that shows *where* the candidate set collapses.
 *
 * Stages, in order, mirroring the loop below:
 *   1. totalNodesExamined      — every node graph.nodes() yields
 *   2. passedNameCheck         — attrs.name is truthy
 *   3. passedFileCheck         — attrs.file || attrs.filePath is truthy
 *   4. passedRelevantKind      — isRelevantForDeadCodeDetection(attrs) true
 *      rejectedByKind          — breakdown of what got rejected at stage 4,
 *                                keyed by attrs.kind
 *   5. passedExportedCheck     — for const/let/var/variable, exported===true
 *                                (folded into stage 4 in the real predicate;
 *                                counted separately here for visibility)
 *   6. passedInDegreeZero      — graph.inDegree(node) === 0
 *   7. survivedExclusion       — shouldExclude(...) returned null
 *      exclusionByReason       — per-reason breakdown of what got excluded
 *   8. (see analyzeDeadCode in index.ts) survivedConfidenceFilter
 */
export interface DeadCodeFunnelStats {
  totalNodesExamined: number;
  passedNameCheck: number;
  passedFileCheck: number;
  passedRelevantKind: number;
  rejectedByKind: Record<string, number>;
  passedExportedCheck: number;
  passedInDegreeZero: number;
  survivedExclusion: number;
  exclusionByReason: Record<string, number>;
}

function isFunnelDebugEnabled(debug: boolean): boolean {
  return debug || process.env.DEPWIRE_DEBUG_FUNNEL === "1";
}

function newFunnelStats(): DeadCodeFunnelStats {
  return {
    totalNodesExamined: 0,
    passedNameCheck: 0,
    passedFileCheck: 0,
    passedRelevantKind: 0,
    rejectedByKind: {},
    passedExportedCheck: 0,
    passedInDegreeZero: 0,
    survivedExclusion: 0,
    exclusionByReason: {},
  };
}

export function logFunnelStats(funnel: DeadCodeFunnelStats, label = "dead-code funnel"): void {
  console.error(`\n🔬 Debug: ${label}`);
  console.error(`  1. Total nodes examined:        ${funnel.totalNodesExamined}`);
  console.error(`  2. Passed name check:           ${funnel.passedNameCheck}`);
  console.error(`  3. Passed file check:           ${funnel.passedFileCheck}`);
  console.error(`  4. Passed relevant-kind check:  ${funnel.passedRelevantKind}`);
  const rejected = Object.entries(funnel.rejectedByKind).sort((a, b) => b[1] - a[1]);
  if (rejected.length > 0) {
    console.error(`     Rejected by kind:`);
    for (const [kind, count] of rejected) {
      console.error(`       - ${kind || "(no kind)"}: ${count}`);
    }
  }
  console.error(`  5. Passed exported check:       ${funnel.passedExportedCheck}`);
  console.error(`  6. Passed inDegree===0 check:   ${funnel.passedInDegreeZero}`);
  console.error(`  7. Survived shouldExclude:      ${funnel.survivedExclusion}`);
  const exclusions = Object.entries(funnel.exclusionByReason).sort((a, b) => b[1] - a[1]);
  if (exclusions.length > 0) {
    console.error(`     Excluded by reason:`);
    for (const [reason, count] of exclusions) {
      console.error(`       - ${reason}: ${count}`);
    }
  }
}
/* ── END DIAGNOSTIC INSTRUMENTATION HEADER ── */

export function findDeadSymbols(
  graph: Graph,
  projectRoot: string,
  includeTests = false,
  debug = false,
  includeFixtures = false
): { symbols: DeadSymbol[]; stats: ExclusionStats; funnel?: DeadCodeFunnelStats } {
  const deadSymbols: DeadSymbol[] = [];
  const context: ExclusionContext = { graph, projectRoot };
  const funnelEnabled = isFunnelDebugEnabled(debug);
  const funnel: DeadCodeFunnelStats | undefined = funnelEnabled ? newFunnelStats() : undefined;
  
  const stats: ExclusionStats = {
    total: 0,
    excludedByTestFile: 0,
    excludedByEntryPoint: 0,
    excludedByConfigFile: 0,
    excludedByTypeDeclaration: 0,
    excludedByDefaultExport: 0,
    excludedByFrameworkDir: 0,
    excludedByPossibleUse: 0,
  };

  const packageEntryPoints = getPackageEntryPoints(projectRoot);
  const frameworkMarkers = detectFrameworkMarkers(projectRoot);

  if (debug) {
    console.log("\n🔍 Debug: Graph Structure");
    console.log(`Total nodes in graph: ${graph.order}`);
    console.log(`Total edges in graph: ${graph.size}`);
    
    let nodesWithZeroInDegree = 0;
    let nodesWithZeroOutDegree = 0;
    
    graph.forEachNode((node) => {
      if (graph.inDegree(node) === 0) nodesWithZeroInDegree++;
      if (graph.outDegree(node) === 0) nodesWithZeroOutDegree++;
    });
    
    console.log(`Nodes with inDegree=0: ${nodesWithZeroInDegree}`);
    console.log(`Nodes with outDegree=0: ${nodesWithZeroOutDegree}`);
    
    if (nodesWithZeroInDegree <= 10) {
      console.log("\nSample nodes with inDegree=0:");
      let count = 0;
      graph.forEachNode((node) => {
        if (graph.inDegree(node) === 0 && count < 10) {
          const attrs = graph.getNodeAttributes(node);
          const filePath = attrs.file || attrs.filePath || "unknown";
          console.log(`  - ${attrs.name} (${attrs.kind}) in ${canonicalPath(filePath, projectRoot)}`);
          count++;
        }
      });
    }
  }

  for (const node of graph.nodes()) {
    const attrs = graph.getNodeAttributes(node);

    if (funnel) funnel.totalNodesExamined++;

    if (!attrs.name) continue;
    if (funnel) funnel.passedNameCheck++;
    
    if (!attrs.file && !attrs.filePath) {
      if (debug) {
        console.log(`Skipping node ${attrs.name} - no file attribute`);
      }
      continue;
    }
    if (funnel) funnel.passedFileCheck++;
    
    const filePath = attrs.file || attrs.filePath;
    
    if (!isRelevantForDeadCodeDetection(attrs)) {
      if (funnel) {
        const kind = attrs.kind || "(no kind)";
        funnel.rejectedByKind[kind] = (funnel.rejectedByKind[kind] || 0) + 1;
      }
      continue;
    }
    if (funnel) {
      funnel.passedRelevantKind++;
      // The exported-only check for const/let/var/variable is folded into
      // isRelevantForDeadCodeDetection above (a node that reaches this point
      // has already satisfied it for those kinds), so this counter mirrors
      // passedRelevantKind for those kinds and equals it for all other kinds.
      funnel.passedExportedCheck++;
    }

    const inDegree = graph.inDegree(node);

    if (inDegree === 0) {
      if (funnel) funnel.passedInDegreeZero++;
      stats.total++;
      
      const exclusionReason = shouldExclude(attrs, context, includeTests, packageEntryPoints, includeFixtures, frameworkMarkers);
      
      // A name used on something that could not be followed, or a function written as a value
      // and handed on, may be in use. That is not enough to call it dead.
      if (!exclusionReason && (attrs.metadata?.possibleUses || attrs.metadata?.functionValue)) {
        stats.excludedByPossibleUse++;
        if (funnel) funnel.exclusionByReason.possible = (funnel.exclusionByReason.possible || 0) + 1;
        continue;
      }

      if (exclusionReason) {
        switch (exclusionReason) {
          case "test": stats.excludedByTestFile++; break;
          case "entry": stats.excludedByEntryPoint++; break;
          case "config": stats.excludedByConfigFile++; break;
          case "types": stats.excludedByTypeDeclaration++; break;
          case "default": stats.excludedByDefaultExport++; break;
          case "framework": stats.excludedByFrameworkDir++; break;
        }
        if (funnel) {
          funnel.exclusionByReason[exclusionReason] = (funnel.exclusionByReason[exclusionReason] || 0) + 1;
        }
        continue;
      }

      if (funnel) funnel.survivedExclusion++;

      deadSymbols.push({
        name: attrs.name,
        kind: attrs.kind || "unknown",
        file: filePath,
        line: attrs.startLine || 0,
        exported: attrs.exported || false,
        dependents: 0,
        confidence: "high",
        reason: "Zero dependents",
      });
    }
  }

  if (debug) {
    console.log("\n🔍 Debug: Exclusion Statistics");
    console.log(`Total symbols with 0 incoming edges: ${stats.total}`);
    console.log(`Excluded by test file: ${stats.excludedByTestFile}`);
    console.log(`Excluded by entry point: ${stats.excludedByEntryPoint}`);
    console.log(`Excluded by config file: ${stats.excludedByConfigFile}`);
    console.log(`Excluded by type declaration: ${stats.excludedByTypeDeclaration}`);
    console.log(`Excluded by default export: ${stats.excludedByDefaultExport}`);
    console.log(`Excluded by framework dir: ${stats.excludedByFrameworkDir}`);
    console.log(`Excluded by possible use: ${stats.excludedByPossibleUse}`);
    console.log(`Remaining dead symbols: ${deadSymbols.length}\n`);
  }

  if (funnel) {
    logFunnelStats(funnel);
  }

  return { symbols: deadSymbols, stats, funnel };
}

function isRelevantForDeadCodeDetection(attrs: any): boolean {
  const kind = attrs.kind;
  
  const relevantKinds = [
    "function",
    "class",
    "interface",
    "type",
    "type_alias",
    "enum",
    "const",
    "constant",
    "let",
    "var",
    "variable",
    "method",
    "property",
    "module"
  ];
  
  if (!relevantKinds.includes(kind)) {
    return false;
  }
  
  if (kind === "const" || kind === "let" || kind === "var" || kind === "variable" || kind === "module") {
    return attrs.exported === true;
  }
  
  return true;
}

function getPackageEntryPoints(projectRoot: string): Set<string> {
  const entryPoints = new Set<string>();
  const resolvedRoot = path.resolve(projectRoot);
  const packageJsonPath = path.resolve(resolvedRoot, "package.json");
  
  if (!isWithinRoot(packageJsonPath, resolvedRoot) || !existsSync(packageJsonPath)) {
    return entryPoints;
  }
  
  try {
    const packageJson = JSON.parse(readFileSync(packageJsonPath, "utf-8"));
    
    if (packageJson.main) {
      entryPoints.add(path.resolve(projectRoot, packageJson.main));
    }
    
    if (packageJson.module) {
      entryPoints.add(path.resolve(projectRoot, packageJson.module));
    }
    
    if (packageJson.exports) {
      const addExports = (exp: any) => {
        if (typeof exp === "string") {
          entryPoints.add(path.resolve(projectRoot, exp));
        } else if (typeof exp === "object") {
          for (const key in exp) {
            if (typeof exp[key] === "string") {
              entryPoints.add(path.resolve(projectRoot, exp[key]));
            } else if (typeof exp[key] === "object") {
              addExports(exp[key]);
            }
          }
        }
      };
      addExports(packageJson.exports);
    }
  } catch (e) {
  }
  
  return entryPoints;
}

function shouldExclude(
  attrs: any,
  context: ExclusionContext,
  includeTests: boolean,
  packageEntryPoints: Set<string>,
  includeFixtures = false,
  frameworkMarkers: FrameworkMarkers = NO_FRAMEWORK_MARKERS
): string | null {
  const filePath = attrs.file || attrs.filePath;
  
  if (!filePath) {
    return null;
  }
  
  // filePath is project-relative by design (see ParsedFile.filePath contract
  // in src/utils/files.ts and src/parser/cache.ts). Resolve it against
  // projectRoot before any path.relative/comparison — passing a relative
  // path straight to path.relative() makes Node silently resolve it against
  // process.cwd() instead, which is environment-dependent and unrelated to
  // the repo being analyzed. path.resolve() is a no-op if filePath is
  // already absolute, so this is safe regardless of caller.
  const absoluteFilePath = path.resolve(context.projectRoot, filePath);
  const relativePath = canonicalPath(absoluteFilePath, context.projectRoot);

  if (!includeTests && isTestFile(relativePath)) {
    return "test";
  }

  if (isExcludedFromOrphanReporting(relativePath, { includeFixtures })) {
    return "test";
  }

  if (isRealPackageEntryPoint(absoluteFilePath, packageEntryPoints)) {
    return "entry";
  }

  if (isConfigFile(relativePath)) {
    return "config";
  }

  if (isTypeDeclarationFile(relativePath)) {
    return "types";
  }

  if (attrs.kind === "default") {
    return "default";
  }

  if (isFrameworkAutoLoadedFile(relativePath, frameworkMarkers)) {
    return "framework";
  }

  // C++ specific exclusions
  if (isCppExcluded(attrs)) {
    return "framework";
  }

  // Kotlin specific exclusions
  if (isKotlinExcluded(attrs)) {
    return "framework";
  }

  // PHP specific exclusions
  if (isPhpExcluded(attrs)) {
    return "framework";
  }

  // Swift specific exclusions
  if (isSwiftExcluded(attrs)) {
    return "framework";
  }

  // Mojo specific exclusions
  if (isMojoExcluded(attrs)) {
    return "framework";
  }

  // Ruby specific exclusions
  if (isRubyExcluded(attrs)) {
    return "framework";
  }

  // Dart specific exclusions
  if (isDartExcluded(attrs)) {
    return "framework";
  }

  // R specific exclusions
  if (isRExcluded(attrs)) {
    return "framework";
  }

  return null;
}

function isRealPackageEntryPoint(filePath: string, packageEntryPoints: Set<string>): boolean {
  const normalizedPath = path.normalize(filePath);
  
  for (const entryPoint of packageEntryPoints) {
    const normalizedEntry = path.normalize(entryPoint);
    if (normalizedPath === normalizedEntry || 
        normalizedPath === normalizedEntry.replace(/\.(js|ts)$/, ".ts") ||
        normalizedPath === normalizedEntry.replace(/\.(js|ts)$/, ".js") ||
        normalizedPath === normalizedEntry.replace(/\.([cm])js$/, ".$1ts")) {
      return true;
    }
  }
  
  return false;
}

// Directory segment names that mark a file as test-only, regardless of
// whether they appear at the start, middle, or end of the path. Matching on
// segments (not "/dir/" substrings) is required so that a root-level
// `tests/foo.py` — filePath === "tests/foo.py", no leading slash — is
// still recognized. A substring check for "/tests/" never matches that
// path, which is the #13 bug: pure-Python (and many JS) repos put tests at
// the project root, not nested under something else.
// `spec` is deliberately not a directory marker. In OpenAPI/protocol/RFC
// repositories it commonly contains production declarations. Test files in
// such a directory are still excluded by their explicit `.spec.` filename.
const TEST_DIR_SEGMENTS = new Set(["test", "tests", "__tests__"]);

function isTestFile(filePath: string): boolean {
  const segments = canonicalPath(filePath).split("/");
  if (segments.some((seg) => TEST_DIR_SEGMENTS.has(seg))) {
    return true;
  }

  const filename = segments[segments.length - 1] || "";
  return filename.includes(".test.") || filename.includes(".spec.") || filename.includes("_spec.");
}

function isConfigFile(filePath: string): boolean {
  return (
    filePath.includes(".config.") ||
    filePath.includes("config/") ||
    filePath.includes("vite.config") ||
    filePath.includes("rollup.config") ||
    filePath.includes("webpack.config")
  );
}

function isTypeDeclarationFile(filePath: string): boolean {
  return /\.d\.[cm]?ts$/.test(filePath);
}

/**
 * Presence of framework markers at the project root, detected once per
 * findDeadSymbols() call (not per-file — the project root doesn't change
 * mid-scan). See #10: directory names like "app/" and "api/" are common,
 * legitimate names outside any framework, so auto-load exclusion must be
 * gated on real evidence that the matching framework is actually in use.
 */
export interface FrameworkMarkers {
  /** Next.js / Nuxt-style file-based routing: pages/, app/, api/ */
  nextOrNuxt: boolean;
  /** Node server/CLI frameworks: routes/, middleware/, commands/, controller(s)/ */
  nodeFramework: boolean;
  /** Ruby on Rails: app/, routes/, controller(s)/ */
  rails: boolean;
  /** ASP.NET Core (.csproj/.sln at root): Controllers/, Hubs/, Migrations/ */
  dotnet: boolean;
  /** Java / Spring / Jakarta (pom.xml, Gradle): controller(s)/, service/, repository/, config(uration)/ */
  javaSpring: boolean;
}

const NO_FRAMEWORK_MARKERS: FrameworkMarkers = {
  nextOrNuxt: false,
  nodeFramework: false,
  rails: false,
  dotnet: false,
  javaSpring: false,
};

const NODE_FRAMEWORK_DEPS = [
  "express", "koa", "fastify", "hapi", "@hapi/hapi", "@nestjs/core",
  "commander", "yargs", "oclif",
];

function detectFrameworkMarkers(projectRoot: string): FrameworkMarkers {
  const resolvedRoot = path.resolve(projectRoot);
  const exists = (rel: string) => existsSync(path.join(resolvedRoot, rel));
  const hasRootFileWithExt = (ext: string): boolean => {
    try {
      return readdirSync(resolvedRoot).some((f) => f.endsWith(ext));
    } catch {
      return false;
    }
  };

  let deps = new Set<string>();
  try {
    const pkgPath = path.join(resolvedRoot, "package.json");
    if (existsSync(pkgPath)) {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf-8"));
      deps = new Set([
        ...Object.keys(pkg.dependencies || {}),
        ...Object.keys(pkg.devDependencies || {}),
      ]);
    }
  } catch {
    // Malformed package.json — treat as no dependency evidence.
  }

  const nextOrNuxt =
    exists("next.config.js") || exists("next.config.mjs") ||
    exists("next.config.ts") || exists("next.config.cjs") ||
    exists("nuxt.config.js") || exists("nuxt.config.ts") ||
    deps.has("next") || deps.has("nuxt") || deps.has("nuxt3");

  const nodeFramework = NODE_FRAMEWORK_DEPS.some((dep) => deps.has(dep));

  const rails = exists("Gemfile") || exists("config/routes.rb");

  const dotnet = hasRootFileWithExt(".csproj") || hasRootFileWithExt(".sln");

  const javaSpring =
    exists("pom.xml") || exists("build.gradle") || exists("build.gradle.kts");

  return { nextOrNuxt, nodeFramework, rails, dotnet, javaSpring };
}

function isFrameworkAutoLoadedFile(
  filePath: string,
  markers: FrameworkMarkers = NO_FRAMEWORK_MARKERS
): boolean {
  const segments = canonicalPath(filePath).split("/");
  const has = (seg: string) => segments.includes(seg);

  if (
    (markers.nextOrNuxt || markers.nodeFramework) &&
    (has("pages") || has("app") || has("api") || has("routes") || has("middleware"))
  ) {
    return true;
  }

  if (markers.rails && (has("app") || has("routes") || has("controllers") || has("controller"))) {
    return true;
  }

  if (markers.nodeFramework && (has("commands") || has("controllers") || has("controller"))) {
    return true;
  }

  if (markers.dotnet && (has("Controllers") || has("Hubs") || has("Migrations"))) {
    return true;
  }

  if (
    markers.javaSpring &&
    (has("controller") || has("controllers") || has("service") || has("repository") ||
      has("config") || has("configuration"))
  ) {
    return true;
  }

  return false;
}

/**
 * C++ specific dead code exclusions
 */
function isCppExcluded(attrs: any): boolean {
  const filePath = attrs.file || attrs.filePath || '';
  const name = attrs.name || '';
  const kind = attrs.kind || '';

  // Header files may be used by external consumers
  if (/\.(?:h|hpp|hh|hxx|h\+\+|inl|ipp)$/.test(filePath)) {
    return true;
  }

  // main() is always an entry point
  if (name === 'main') return true;

  // Operator overloads may be called implicitly
  if (name.startsWith('operator')) return true;

  // Destructors are called implicitly
  if (name.startsWith('~')) return true;

  // Virtual functions may be called via vtable
  // (We check the source text for 'virtual' keyword — heuristic)

  // [[nodiscard]] functions are intentionally exported
  // (checked via source text in caller)

  // Macros and constants in headers are meant to be consumed
  if (kind === 'constant' && /\.(?:h|hpp)$/.test(filePath)) return true;

  return false;
}

/**
 * Kotlin specific dead code exclusions
 */
function isKotlinExcluded(attrs: any): boolean {
  const filePath = attrs.file || attrs.filePath || '';
  const name = attrs.name || '';

  // Only apply to Kotlin files
  if (!filePath.endsWith('.kt') && !filePath.endsWith('.kts')) return false;

  // main() is always an entry point
  if (name === 'main') return true;

  // Override functions are called polymorphically
  // (Heuristic — the name itself isn't enough, but we err on the side of exclusion)

  // Android lifecycle functions
  const androidLifecycle = ['onCreate', 'onStart', 'onResume', 'onPause', 'onStop', 'onDestroy',
    'onCreateView', 'onViewCreated', 'onDestroyView', 'onSaveInstanceState', 'onRestoreInstanceState',
    'onActivityResult', 'onRequestPermissionsResult', 'onConfigurationChanged', 'onNewIntent'];
  if (androidLifecycle.includes(name)) return true;

  // Serialization functions
  if (['readObject', 'writeObject', 'readResolve', 'writeReplace'].includes(name)) return true;

  // Operator overloads (operator fun)
  if (name.startsWith('operator')) return true;

  return false;
}

/**
 * PHP specific dead code exclusions
 */
function isPhpExcluded(attrs: any): boolean {
  const filePath = attrs.file || attrs.filePath || '';
  const name = attrs.name || '';

  if (!filePath.endsWith('.php')) return false;

  const magicMethods = [
    '__construct', '__destruct', '__call', '__callStatic',
    '__get', '__set', '__isset', '__unset',
    '__sleep', '__wakeup', '__serialize', '__unserialize',
    '__toString', '__invoke', '__set_state', '__clone', '__debugInfo',
  ];
  if (magicMethods.includes(name)) return true;

  const wpHooks = ['init', 'admin_init', 'wp_enqueue_scripts', 'admin_enqueue_scripts',
    'widgets_init', 'register_activation_hook', 'register_deactivation_hook',
    'add_action', 'add_filter', 'activate', 'deactivate'];
  if (wpHooks.includes(name)) return true;

  const laravelMethods = ['register', 'boot', 'handle', 'authorize',
    'rules', 'messages', 'prepareForValidation', 'failed',
    'broadcastOn', 'broadcastAs', 'broadcastWith'];
  if (laravelMethods.includes(name)) return true;

  const symfonyMethods = ['__invoke', 'getSubscribedEvents', 'getSubscribedServices',
    'configureOptions', 'buildForm', 'load', 'getConfigTreeBuilder'];
  if (symfonyMethods.includes(name)) return true;

  if (name.startsWith('test') || name === 'setUp' || name === 'tearDown' ||
    name === 'setUpBeforeClass' || name === 'tearDownAfterClass') return true;

  return false;
}

/**
 * Swift specific dead code exclusions
 */
function isSwiftExcluded(attrs: any): boolean {
  const filePath = attrs.file || attrs.filePath || '';
  const name = attrs.name || '';

  if (!filePath.endsWith('.swift')) return false;

  // @main entry points
  if (name === 'main') return true;

  // AppDelegate / SceneDelegate lifecycle methods
  const appLifecycle = [
    'application', 'applicationDidFinishLaunching', 'applicationWillTerminate',
    'applicationDidBecomeActive', 'applicationWillResignActive',
    'applicationDidEnterBackground', 'applicationWillEnterForeground',
    'scene', 'sceneDidDisconnect', 'sceneDidBecomeActive',
    'sceneWillResignActive', 'sceneWillEnterForeground', 'sceneDidEnterBackground',
  ];
  if (appLifecycle.includes(name)) return true;

  // SwiftUI View body property and PreviewProvider
  if (name === 'body' || name === 'previews') return true;

  // Protocol conformance methods (common required methods)
  const protocolMethods = [
    'hash', 'encode', 'init', 'deinit',
    'tableView', 'collectionView', 'numberOfSections', 'numberOfRowsInSection',
    'cellForRowAt', 'didSelectRowAt',
  ];
  if (protocolMethods.includes(name)) return true;

  // @IBAction / @IBOutlet are called from Interface Builder
  // @objc methods are called from Objective-C runtime

  // Codable auto-synthesis
  if (['encode', 'decode', 'init(from:)'].includes(name)) return true;

  // XCTestCase test methods
  if (name.startsWith('test') || name === 'setUp' || name === 'tearDown' ||
    name === 'setUpWithError' || name === 'tearDownWithError') return true;

  return false;
}

/**
 * Mojo specific dead code exclusions
 */
function isMojoExcluded(attrs: any): boolean {
  const filePath = attrs.file || attrs.filePath || '';
  const name = attrs.name || '';

  if (!filePath.endsWith('.mojo') && !filePath.endsWith('.🔥')) return false;

  // @value structs have auto-generated methods
  // @export decorated functions are exported to C ABI
  // These are detected by name patterns since we can't inspect decorators from the graph

  // Lifecycle methods (required by value semantics)
  const lifecycleMethods = [
    '__init__', '__copyinit__', '__moveinit__', '__del__',
    '__enter__', '__exit__',
  ];
  if (lifecycleMethods.includes(name)) return true;

  // Trait implementations (required by trait conformance)
  const traitMethods = [
    '__str__', '__repr__', '__len__', '__getitem__', '__setitem__',
    '__eq__', '__ne__', '__lt__', '__le__', '__gt__', '__ge__',
    '__add__', '__sub__', '__mul__', '__truediv__', '__floordiv__',
    '__hash__', '__bool__', '__int__', '__float__',
    '__iter__', '__next__', '__contains__',
  ];
  if (traitMethods.includes(name)) return true;

  // MLIR dialect operations (low-level Mojo internals)
  if (name.startsWith('__mlir_') || name.startsWith('_mlir_')) return true;

  // main is always an entry point
  if (name === 'main') return true;

  return false;
}

/**
 * Ruby specific dead code exclusions
 */
function isRubyExcluded(attrs: any): boolean {
  const filePath = attrs.file || attrs.filePath || '';
  const name = attrs.name || '';

  if (!filePath.endsWith('.rb') && !filePath.endsWith('.rake') && !filePath.endsWith('.gemspec') && !filePath.endsWith('.ru')) return false;

  // Rails controller callbacks
  const railsCallbacks = [
    'before_action', 'after_action', 'around_action',
    'before_filter', 'after_filter', 'around_filter',
  ];
  if (railsCallbacks.includes(name)) return true;

  // ActiveRecord lifecycle callbacks
  const arCallbacks = [
    'before_save', 'after_save', 'before_create', 'after_create',
    'before_update', 'after_update', 'before_destroy', 'after_destroy',
    'before_validation', 'after_validation',
    'after_commit', 'after_rollback', 'after_initialize', 'after_find',
  ];
  if (arCallbacks.includes(name)) return true;

  // Rake task definitions
  if (filePath.endsWith('.rake') || name === 'task') return true;

  // RSpec/Minitest methods
  if (['it', 'describe', 'context', 'specify', 'subject', 'let', 'let!', 'before', 'after'].includes(name)) return true;
  if (name.startsWith('test_')) return true;

  // Rails concerns (included do blocks)
  if (name === 'included' || name === 'class_methods') return true;

  // initialize is always called implicitly
  if (name === 'initialize') return true;

  // Dynamic dispatch methods
  if (name === 'method_missing' || name === 'respond_to_missing?') return true;

  // ActiveSupport::Concern blocks
  if (name === 'concern' || name === 'concerning') return true;

  // Pundit policy methods
  const policyMethods = ['index?', 'show?', 'create?', 'new?', 'update?', 'edit?', 'destroy?'];
  if (policyMethods.includes(name)) return true;

  // Devise strategy methods
  const deviseMethods = ['authenticate!', 'valid?', 'authenticate_user!', 'current_user'];
  if (deviseMethods.includes(name)) return true;

  // Rails entry points
  if (name === 'main') return true;

  return false;
}

/**
 * Dart/Flutter specific dead code exclusions
 */
function isDartExcluded(attrs: any): boolean {
  const filePath = attrs.file || attrs.filePath || '';
  const name = attrs.name || '';

  if (!filePath.endsWith('.dart')) return false;

  // main() is always an entry point
  if (name === 'main') return true;

  // Flutter widget lifecycle methods
  const widgetLifecycle = [
    'initState', 'dispose', 'build', 'didChangeDependencies', 'didUpdateWidget',
    'deactivate', 'reassemble', 'setState', 'createState',
  ];
  if (widgetLifecycle.includes(name)) return true;

  // Object override methods
  if (['toString', 'hashCode', 'operator==', 'noSuchMethod'].includes(name)) return true;

  // Serialization methods
  if (['fromJson', 'toJson', 'fromMap', 'toMap', 'copyWith'].includes(name)) return true;

  // Test methods
  if (['test', 'testWidgets', 'group', 'setUp', 'tearDown', 'setUpAll', 'tearDownAll'].includes(name)) return true;

  // Riverpod providers
  const riverpodPatterns = ['Provider', 'StateProvider', 'FutureProvider', 'StreamProvider',
    'StateNotifierProvider', 'ChangeNotifierProvider', 'NotifierProvider', 'AsyncNotifierProvider'];
  if (riverpodPatterns.some(p => name.includes(p))) return true;

  // Bloc/Cubit event handlers (mapEventToState, on<Event>)
  if (name.startsWith('mapEventToState') || name.startsWith('on')) return true;

  // GetX controllers and bindings
  if (['onInit', 'onReady', 'onClose', 'dependencies'].includes(name)) return true;

  // @override annotated methods commonly called by framework
  const frameworkMethods = ['paint', 'shouldRepaint', 'shouldRebuild', 'performLayout',
    'hitTest', 'debugFillProperties', 'toDiagnosticsNode'];
  if (frameworkMethods.includes(name)) return true;

  return false;
}

/**
 * R specific dead code exclusions
 */
function isRExcluded(attrs: any): boolean {
  const filePath = attrs.file || attrs.filePath || '';
  const name = attrs.name || '';

  // Only apply to R files
  const isRFile = filePath.endsWith('.R') || filePath.endsWith('.r') || filePath.endsWith('.Rmd') || filePath.endsWith('.rmd');
  if (!isRFile) return false;

  // Shiny app entry points
  if (['ui', 'server', 'shinyApp', 'shinyUI', 'shinyServer', 'runApp'].includes(name)) return true;

  // plumber entry point
  if (name === 'pr' || name === 'plumber') return true;

  // R6 class lifecycle methods
  if (['initialize', 'finalize', 'print', 'clone', 'format'].includes(name)) return true;

  // S3 generic dispatch methods (any function with .classname suffix)
  if (name.includes('.') && !name.startsWith('.')) {
    const parts = name.split('.');
    if (parts.length >= 2 && parts[0].length > 0) return true;
  }

  // S4 method definitions registered via setMethod()
  if (name.startsWith('setMethod') || name.startsWith('setGeneric') || name.startsWith('setClass')) return true;

  // testthat test files
  if (filePath.includes('tests/testthat/') || filePath.includes('tests\\testthat\\')) return true;

  // testthat methods
  if (['test_that', 'describe', 'it', 'context', 'setup', 'teardown'].includes(name)) return true;
  if (name.startsWith('expect_')) return true;

  // R Markdown setup chunks
  if (name === 'setup' && filePath.endsWith('.Rmd')) return true;

  // Package hooks
  if (['.onLoad', '.onAttach', '.onUnload', '.onDetach', '.First', '.Last'].includes(name)) return true;

  // Operator overloading methods
  const operatorPrefixes = ['+.', '-.', '*.', '/.', '^.', '==.', '<.', '>.', '&.', '|.', '!.', '[.', '[[.', '$.'];
  if (operatorPrefixes.some(op => name.startsWith(op))) return true;

  return false;
}
