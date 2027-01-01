import { hideMacroWords } from './c-macros.js';
import { withSyntaxErrors, withSyntaxNotApplicable } from './syntax-errors.js';
import { canonicalPath } from '../graph/paths.js';
import { getParser } from './wasm-init.js';
import { SymbolNode, SymbolEdge, ParsedFile, LanguageParser } from './types.js';
import { dirname, join, relative, basename, extname } from 'path';
import { existsSync, readFileSync, readdirSync, statSync } from 'fs';

interface Context {
  filePath: string;
  projectRoot: string;
  sourceCode: string;
  symbols: SymbolNode[];
  edges: SymbolEdge[];
  currentScope: string[];
  currentClass: string | null;
  currentNamespace: string | null;
  imports: Map<string, string>;
  isBuildFile: boolean;
  /** Methods of which only the declaration was seen yet. */
  prototypes: Set<SymbolNode>;
}

export function parseCppFile(
  filePath: string,
  sourceCode: string,
  projectRoot: string
): ParsedFile {
  // Handle CMakeLists.txt
  if (basename(filePath) === 'CMakeLists.txt') {
    return withSyntaxNotApplicable(parseCMakeLists(filePath, sourceCode, projectRoot));
  }

  // Handle conanfile.txt
  if (basename(filePath) === 'conanfile.txt') {
    return withSyntaxNotApplicable(parseConanfileTxt(filePath, sourceCode, projectRoot));
  }

  // Handle vcpkg.json
  if (basename(filePath) === 'vcpkg.json') {
    return withSyntaxNotApplicable(parseVcpkgJson(filePath, sourceCode, projectRoot));
  }

  const parser = getParser('cpp');
  const tree = parser.parse(hideMacroWords(sourceCode), null, { bufferSize: 1024 * 1024 });

  const context: Context = {
    filePath,
    projectRoot,
    sourceCode,
    symbols: [],
    edges: [],
    currentScope: [],
    currentClass: null,
    currentNamespace: null,
    imports: new Map(),
    isBuildFile: false,
    prototypes: new Set(),
  };

  walkNode(tree.rootNode, context);

  return withSyntaxErrors({
    filePath,
    symbols: context.symbols,
    edges: context.edges,
  }, tree!.rootNode, sourceCode);
}

function walkNode(node: Parser.SyntaxNode, context: Context): void {
  const handledChildren = processNode(node, context);

  if (handledChildren) return;

  for (const child of node.namedChildren) {
    if (child) {
      walkNode(child, context);
    }
  }
}

function processNode(node: Parser.SyntaxNode, context: Context): boolean {
  switch (node.type) {
    case 'namespace_definition':
      processNamespaceDefinition(node, context);
      return true;
    case 'class_specifier':
      processClassSpecifier(node, context);
      return true;
    case 'struct_specifier':
      processStructSpecifier(node, context);
      return true;
    case 'union_specifier':
      processUnionSpecifier(node, context);
      return true;
    case 'enum_specifier':
      processEnumSpecifier(node, context);
      return false;
    case 'function_definition':
      processFunctionDefinition(node, context);
      return true;
    case 'declaration':
      processDeclaration(node, context);
      return false;
    case 'field_declaration':
      processFieldDeclaration(node, context);
      return false;
    case 'alias_declaration':
      processAliasDeclaration(node, context);
      return false;
    case 'type_definition':
      processTypeDefinition(node, context);
      return false;
    case 'preproc_include':
      processIncludeDirective(node, context);
      return false;
    case 'preproc_def':
    case 'preproc_function_def':
      processMacroDefinition(node, context);
      return false;
    case 'template_declaration':
      processTemplateDeclaration(node, context);
      return false;
    case 'call_expression':
      processCallExpression(node, context);
      return false;
    case 'static_assert_declaration':
      processStaticAssert(node, context);
      return false;
    default:
      return false;
  }
}

// ─── Namespace ────────────────────────────────────────────────

function processNamespaceDefinition(node: Parser.SyntaxNode, context: Context): void {
  const nameNode = node.childForFieldName('name');
  // Anonymous namespace — skip naming but still walk body
  const localName = nameNode ? nodeText(nameNode, context).replace(/::/g, '.') : '<anonymous>';
  const name = localName === '<anonymous>'
    ? localName
    : context.currentNamespace ? `${context.currentNamespace}.${localName}` : localName;

  if (name !== '<anonymous>') {
    const symbolId = `${context.filePath}::${name}`;

    context.symbols.push({
      id: symbolId,
      name,
      kind: 'module',
      filePath: context.filePath,
      startLine: node.startPosition.row + 1,
      endLine: node.endPosition.row + 1,
      exported: true,
    });
  }

  const oldNamespace = context.currentNamespace;
  context.currentNamespace = name !== '<anonymous>' ? name : oldNamespace;
  if (name !== '<anonymous>') context.currentScope.push(name);

  const body = node.childForFieldName('body') || findChildByType(node, 'declaration_list');
  if (body) {
    walkNode(body, context);
  }

  if (name !== '<anonymous>') context.currentScope.pop();
  context.currentNamespace = oldNamespace;
}

// ─── Types ────────────────────────────────────────────────────

function processClassSpecifier(node: Parser.SyntaxNode, context: Context): void {
  processTypeSpecifier(node, context, 'class');
}

function processStructSpecifier(node: Parser.SyntaxNode, context: Context): void {
  processTypeSpecifier(node, context, 'class');
}

function processUnionSpecifier(node: Parser.SyntaxNode, context: Context): void {
  processTypeSpecifier(node, context, 'class');
}

function processTypeSpecifier(
  node: Parser.SyntaxNode,
  context: Context,
  kind: 'class' | 'interface'
): void {
  let nameNode = node.childForFieldName('name');
  let name: string | null = null;

  if (nameNode) {
    name = nodeText(nameNode, context);
    // Strip template parameters: Vector<T> → Vector
    const angleBracketIdx = name.indexOf('<');
    if (angleBracketIdx > 0) {
      name = name.substring(0, angleBracketIdx);
    }
  }

  // If no name, check if this is a typedef: typedef struct { ... } Name;
  if (!name) {
    const parent = node.parent;
    if (parent && parent.type === 'type_definition') {
      const typedefDecl = parent.childForFieldName('declarator');
      if (typedefDecl) {
        name = extractIdentifierFromDeclarator(typedefDecl, context);
      }
    }
  }

  if (!name) return;

  const exported = true; // In C++ headers, types are generally exported
  const scope = context.currentClass || context.currentNamespace || undefined;
  name = name.replace(/\s*::\s*/g, '.');
  const around = context.currentClass || context.currentNamespace;
  const qualifiedName = around ? `${around}.${name}` : name;
  const symbolId = `${context.filePath}::${qualifiedName}`;
  name = name.slice(name.lastIndexOf('.') + 1);
  // `class Value;` and `struct Value *next` only name it.
  if (!node.childForFieldName('body') && node.parent?.type !== 'type_definition') return;

  context.symbols.push({
    id: symbolId,
    name,
    kind,
    filePath: context.filePath,
    startLine: node.startPosition.row + 1,
    endLine: node.endPosition.row + 1,
    exported,
    scope,
  });

  // Process base classes
  const baseClause = findChildByType(node, 'base_class_clause');
  if (baseClause) {
    processBaseClassClause(baseClause, symbolId, context);
  }

  // Enter class scope
  const oldClass = context.currentClass;
  context.currentClass = qualifiedName;
  context.currentScope.push(qualifiedName);

  const body = node.childForFieldName('body') || findChildByType(node, 'field_declaration_list');
  if (body) {
    walkNode(body, context);
  }

  context.currentScope.pop();
  context.currentClass = oldClass;
}

function processBaseClassClause(node: Parser.SyntaxNode, sourceId: string, context: Context): void {
  for (const child of node.children) {
    if (!child) continue;
    // Look for type identifiers in base class specifiers
    if (child.type === 'base_class_specifier' || child.type === 'type_identifier' ||
        child.type === 'qualified_identifier' || child.type === 'template_type') {
      const baseName = extractTypeName(child, context);
      if (baseName) {
        const qualifiedBase = nodeText(child, context)
          .replace(/^(?:public|protected|private|virtual)\s+/g, '')
          .replace(/<.*>/, '')
          .replace(/::/g, '.');
        const exactQualifiedId = `${context.filePath}::${qualifiedBase}`;
        const baseId = context.symbols.some(symbol => symbol.id === exactQualifiedId)
          ? exactQualifiedId
          : resolveSymbol(baseName, context);
        if (baseId) {
          context.edges.push({
            source: sourceId,
            target: baseId,
            kind: 'inherits',
            filePath: context.filePath,
            line: child.startPosition.row + 1,
          });
        }
      }
    }
  }
}

function processEnumSpecifier(node: Parser.SyntaxNode, context: Context): void {
  let nameNode = node.childForFieldName('name');
  let name: string | null = null;

  if (nameNode) {
    name = nodeText(nameNode, context);
  }

  // If no name, check for typedef
  if (!name) {
    const parent = node.parent;
    if (parent && parent.type === 'type_definition') {
      const typedefDecl = parent.childForFieldName('declarator');
      if (typedefDecl) {
        name = extractIdentifierFromDeclarator(typedefDecl, context);
      }
    }
  }

  if (!name) return;

  const around = context.currentClass || context.currentNamespace;
  const qualifiedName = around ? `${around}.${name}` : name;
  const symbolId = `${context.filePath}::${qualifiedName}`;

  context.symbols.push({
    id: symbolId,
    name,
    kind: 'enum',
    filePath: context.filePath,
    startLine: node.startPosition.row + 1,
    endLine: node.endPosition.row + 1,
    exported: true,
  });

  // Extract enum constants from enumerator_list
  const body = node.childForFieldName('body') || findChildByType(node, 'enumerator_list');
  if (body) {
    for (const child of body.children) {
      if (child && child.type === 'enumerator') {
        const constNameNode = child.childForFieldName('name');
        if (!constNameNode) continue;
        const constName = nodeText(constNameNode, context);
        const constId = `${context.filePath}::${qualifiedName}.${constName}`;

        context.symbols.push({
          id: constId,
          name: constName,
          kind: 'constant',
          filePath: context.filePath,
          startLine: child.startPosition.row + 1,
          endLine: child.endPosition.row + 1,
          exported: true,
          scope: name,
        });
      }
    }
  }
}

// ─── Functions ────────────────────────────────────────────────

function processFunctionDefinition(node: Parser.SyntaxNode, context: Context): void {
  const declarator = node.childForFieldName('declarator');
  if (!declarator) return;

  const nameNode = extractFunctionName(declarator);
  if (!nameNode) return;

  const name = functionNameOf(nameNode, context);
  let outOfLineScope = scopeBefore(nameNode, context);
  if (outOfLineScope && context.currentNamespace && !outOfLineScope.startsWith(`${context.currentNamespace}.`)) {
    outOfLineScope = `${context.currentNamespace}.${outOfLineScope}`;
  }

  // Detect constructor: function name matches current class
  const currentClassName = context.currentClass?.split('.').pop() || null;
  const isConstructor = currentClassName !== null && name === currentClassName;
  const isDestructor = name.startsWith('~');

  const isStatic = hasStorageClass(node, 'static', context);
  const exported = !isStatic;
  const methodScope = context.currentClass || outOfLineScope || undefined;
  const scope = methodScope || context.currentNamespace || undefined;
  const symbolId = scope
    ? `${context.filePath}::${scope}.${name}`
    : `${context.filePath}::${name}`;

  const prototype = context.symbols.find(symbol => symbol.id === symbolId && context.prototypes.has(symbol));
  if (prototype) {
    // The definition says where the code is. The declaration above it says who can use it.
    prototype.startLine = node.startPosition.row + 1;
    prototype.endLine = node.endPosition.row + 1;
    context.prototypes.delete(prototype);
  } else {
    context.symbols.push({
      id: symbolId,
      name,
      kind: methodScope ? 'method' : 'function',
      filePath: context.filePath,
      startLine: node.startPosition.row + 1,
      endLine: node.endPosition.row + 1,
      exported,
      scope,
    });
  }

  // Enter function scope
  const scopeName = scope ? `${scope}.${name}` : name;
  context.currentScope.push(scopeName);

  // Walk the parameter list too (default parameter values may contain calls)
  const parameterList = findChildByType(declarator, 'parameter_list');
  if (parameterList) {
    walkNode(parameterList, context);
  }

  const body = node.childForFieldName('body');
  if (body) {
    walkNode(body, context);
  }

  context.currentScope.pop();
}

// ─── Declarations ─────────────────────────────────────────────

function processDeclaration(node: Parser.SyntaxNode, context: Context): void {
  // Top-level declarations — global variables, function declarations
  const parent = node.parent;
  if (!parent || (parent.type !== 'translation_unit' && parent.type !== 'declaration_list')) {
    return;
  }

  const declarator = node.childForFieldName('declarator');
  if (!declarator) return;

  // Check if this is a function declaration (has function_declarator)
  if (containsType(declarator, 'function_declarator')) {
    // This is a function prototype — skip, will be handled by function_definition
    return;
  }

  const name = extractIdentifierFromDeclarator(declarator, context);
  if (!name || name === 'static_assert') return;

  const isStatic = hasStorageClass(node, 'static', context);
  const isConst = nodeText(node, context).includes('const');
  const around = context.currentClass || context.currentNamespace;
  const symbolId = `${context.filePath}::${around ? `${around}.${name}` : name}`;

  context.symbols.push({
    id: symbolId,
    name,
    kind: isConst ? 'constant' : 'variable',
    filePath: context.filePath,
    startLine: node.startPosition.row + 1,
    endLine: node.endPosition.row + 1,
    exported: !isStatic,
  });
}

function processFieldDeclaration(node: Parser.SyntaxNode, context: Context): void {
  const declarator = node.childForFieldName('declarator');
  if (!declarator) return;

  // Skip function declarations inside classes (prototypes)
  if (containsType(declarator, 'function_declarator')) {
    // This is a member function declaration — create a method symbol
    const fnName = extractFunctionName(declarator);
    if (fnName) {
      const name = functionNameOf(fnName, context);
      const scope = context.currentClass || undefined;
      const symbolId = scope
        ? `${context.filePath}::${scope}.${name}`
        : `${context.filePath}::${name}`;

      // Don't duplicate if already processed by function_definition
      if (!context.symbols.find(s => s.id === symbolId)) {
        const exported = !hasAccessSpecifier(node, 'private', context);
        const symbol: SymbolNode = {
          id: symbolId,
          name,
          kind: 'method',
          filePath: context.filePath,
          startLine: node.startPosition.row + 1,
          endLine: node.endPosition.row + 1,
          exported,
          scope,
        };
        context.symbols.push(symbol);
        context.prototypes.add(symbol);
      }
    }
    return;
  }

  const name = extractIdentifierFromDeclarator(declarator, context);
  if (!name) return;

  const scope = context.currentClass || undefined;
  const symbolId = scope
    ? `${context.filePath}::${scope}.${name}`
    : `${context.filePath}::${name}`;

  const isConst = nodeText(node, context).includes('const');
  const isStatic = nodeText(node, context).includes('static');

  context.symbols.push({
    id: symbolId,
    name,
    kind: isConst && isStatic ? 'constant' : 'property',
    filePath: context.filePath,
    startLine: node.startPosition.row + 1,
    endLine: node.endPosition.row + 1,
    exported: !hasAccessSpecifier(node, 'private', context),
    scope,
  });
}

function processAliasDeclaration(node: Parser.SyntaxNode, context: Context): void {
  // using MyVec = std::vector<int>;
  const nameNode = node.childForFieldName('name');
  if (!nameNode) return;

  const name = nodeText(nameNode, context);
  const around = context.currentClass || context.currentNamespace;
  const symbolId = `${context.filePath}::${around ? `${around}.${name}` : name}`;

  context.symbols.push({
    id: symbolId,
    name,
    kind: 'type_alias',
    filePath: context.filePath,
    startLine: node.startPosition.row + 1,
    endLine: node.endPosition.row + 1,
    exported: true,
  });
}

function processTypeDefinition(node: Parser.SyntaxNode, context: Context): void {
  const typeNode = node.childForFieldName('type');
  if (!typeNode) return;

  // struct/enum/union typedef handled in their own processors
  if (typeNode.type === 'struct_specifier' || typeNode.type === 'enum_specifier' || typeNode.type === 'union_specifier') {
    return;
  }

  const declarator = node.childForFieldName('declarator');
  if (!declarator) return;

  const name = extractIdentifierFromDeclarator(declarator, context);
  if (!name) return;

  const around = context.currentClass || context.currentNamespace;
  const symbolId = `${context.filePath}::${around ? `${around}.${name}` : name}`;

  context.symbols.push({
    id: symbolId,
    name,
    kind: 'type_alias',
    filePath: context.filePath,
    startLine: node.startPosition.row + 1,
    endLine: node.endPosition.row + 1,
    exported: true,
  });
}

function processTemplateDeclaration(node: Parser.SyntaxNode, context: Context): void {
  // template<typename T> class/struct/function
  // The inner declaration is already a class_specifier, struct_specifier, or function_definition
  // which will be picked up by processNode. No special handling needed here
  // since walkNode will visit the children.
}

function processStaticAssert(node: Parser.SyntaxNode, context: Context): void {
  const symbolId = `${context.filePath}::static_assert:${node.startPosition.row + 1}`;

  context.symbols.push({
    id: symbolId,
    name: 'static_assert',
    kind: 'constant',
    filePath: context.filePath,
    startLine: node.startPosition.row + 1,
    endLine: node.endPosition.row + 1,
    exported: false,
  });
}

function processMacroDefinition(node: Parser.SyntaxNode, context: Context): void {
  const nameNode = node.childForFieldName('name');
  if (!nameNode) return;

  const name = nodeText(nameNode, context);
  const kind = node.type === 'preproc_function_def' ? 'function' : 'constant';

  const symbolId = `${context.filePath}::${name}`;

  context.symbols.push({
    id: symbolId,
    name,
    kind,
    filePath: context.filePath,
    startLine: node.startPosition.row + 1,
    endLine: node.endPosition.row + 1,
    exported: true,
  });
}

// ─── Includes / Imports ───────────────────────────────────────

function processIncludeDirective(node: Parser.SyntaxNode, context: Context): void {
  const pathNode = node.childForFieldName('path');
  if (!pathNode) return;

  const pathText = nodeText(pathNode, context);
  const isLocalInclude = pathText.startsWith('"') && pathText.endsWith('"');

  if (!isLocalInclude) {
    // System include — record as import symbol but no file edge
    const includeName = pathText.replace(/[<>"]/g, '');
    const symbolId = `${context.filePath}::include:${includeName}`;
    context.symbols.push({
      id: symbolId,
      name: includeName,
      kind: 'import',
      filePath: context.filePath,
      startLine: node.startPosition.row + 1,
      endLine: node.endPosition.row + 1,
      exported: false,
    });
    return;
  }

  const includePath = pathText.slice(1, -1);
  const resolvedFiles = resolveIncludePath(includePath, context.filePath, context.projectRoot);

  if (resolvedFiles.length === 0) return;

  const sourceId = `${context.filePath}::__file__`;

  for (const targetPath of resolvedFiles) {
    const targetId = `${targetPath}::__file__`;

    context.edges.push({
      source: sourceId,
      target: targetId,
      kind: 'imports',
      filePath: context.filePath,
      line: node.startPosition.row + 1,
    });
  }
}

// ─── Calls ────────────────────────────────────────────────────

function processCallExpression(node: Parser.SyntaxNode, context: Context): void {
  if (context.currentScope.length === 0) return;

  const functionNode = node.childForFieldName('function');
  if (!functionNode) return;

  let calleeName: string | null = null;
  let qualifiedCallee: string | null = null;

  if (functionNode.type === 'identifier') {
    calleeName = nodeText(functionNode, context);
  } else if (functionNode.type === 'field_expression' || functionNode.type === 'qualified_identifier') {
    // obj.method() or Namespace::func()
    const nameNode = functionNode.childForFieldName('name') || functionNode.childForFieldName('field');
    if (nameNode) {
      calleeName = nodeText(nameNode, context);
    }
    if (functionNode.type === 'qualified_identifier') {
      qualifiedCallee = nodeText(functionNode, context).replace(/::/g, '.');
    }
  } else if (functionNode.type === 'template_function') {
    const nameNode = functionNode.childForFieldName('name');
    if (nameNode) {
      calleeName = nodeText(nameNode, context);
    }
  }

  if (!calleeName) return;

  // Skip common standard library functions
  const builtins = new Set([
    'printf', 'scanf', 'malloc', 'free', 'memcpy', 'strlen', 'strcmp', 'strcpy', 'strcat',
    'cout', 'cin', 'cerr', 'endl', 'make_shared', 'make_unique', 'make_pair', 'make_tuple',
    'move', 'forward', 'swap', 'begin', 'end', 'size', 'empty', 'push_back', 'emplace_back',
    'insert', 'erase', 'find', 'sort', 'transform', 'for_each', 'accumulate',
    'static_cast', 'dynamic_cast', 'reinterpret_cast', 'const_cast',
  ]);
  if (builtins.has(calleeName)) return;

  const callerId = getCurrentSymbolId(context);
  if (!callerId) return;

  const exactQualifiedId = qualifiedCallee ? `${context.filePath}::${qualifiedCallee}` : null;
  const calleeId = exactQualifiedId && context.symbols.some(symbol => symbol.id === exactQualifiedId)
    ? exactQualifiedId
    : resolveSymbol(calleeName, context);
  if (calleeId) {
    context.edges.push({
      source: callerId,
      target: calleeId,
      kind: 'calls',
      filePath: context.filePath,
      line: node.startPosition.row + 1,
    });
  }
}

// ─── CMakeLists.txt parsing ──────────────────────────────────

function parseCMakeLists(
  filePath: string,
  sourceCode: string,
  projectRoot: string
): ParsedFile {
  const symbols: SymbolNode[] = [];
  const edges: SymbolEdge[] = [];
  const lines = sourceCode.split('\n');

  const projectName = basename(dirname(join(projectRoot, filePath)));
  symbols.push({
    id: `${filePath}::${projectName}`,
    name: projectName,
    kind: 'module',
    filePath,
    startLine: 1,
    endLine: lines.length,
    exported: true,
  });

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    const lineNum = i + 1;

    // find_package(OpenCV REQUIRED)
    const findPkgMatch = line.match(/find_package\s*\(\s*(\w+)/i);
    if (findPkgMatch) {
      symbols.push({
        id: `${filePath}::dep:${findPkgMatch[1]}`,
        name: findPkgMatch[1],
        kind: 'import',
        filePath,
        startLine: lineNum,
        endLine: lineNum,
        exported: false,
      });
    }

    // target_link_libraries(myapp PRIVATE mylib anotherlib)
    const linkLibsMatch = line.match(/target_link_libraries\s*\(\s*\w+\s+(?:PRIVATE|PUBLIC|INTERFACE)?\s*(.*)\)/i);
    if (linkLibsMatch) {
      const libs = linkLibsMatch[1].trim().split(/\s+/).filter(l => l && !['PRIVATE', 'PUBLIC', 'INTERFACE'].includes(l));
      for (const lib of libs) {
        symbols.push({
          id: `${filePath}::dep:${lib}`,
          name: lib,
          kind: 'import',
          filePath,
          startLine: lineNum,
          endLine: lineNum,
          exported: false,
        });
      }
    }

    // add_subdirectory(src/mylib)
    const addSubdirMatch = line.match(/add_subdirectory\s*\(\s*([^\s)]+)/i);
    if (addSubdirMatch) {
      const subdir = addSubdirMatch[1];
      const cmakeDir = dirname(join(projectRoot, filePath));
      const subdirCMake = join(relative(projectRoot, cmakeDir), subdir, 'CMakeLists.txt');
      if (existsSync(join(projectRoot, subdirCMake))) {
        edges.push({
          source: `${filePath}::__file__`,
          target: `${subdirCMake}::__file__`,
          kind: 'imports',
          filePath,
          line: lineNum,
        });
      }
    }

    // project(MyProject VERSION 1.0)
    const projectMatch = line.match(/project\s*\(\s*(\w+)/i);
    if (projectMatch) {
      symbols.push({
        id: `${filePath}::project:${projectMatch[1]}`,
        name: projectMatch[1],
        kind: 'module',
        filePath,
        startLine: lineNum,
        endLine: lineNum,
        exported: true,
      });
    }
  }

  return { filePath, symbols, edges };
}

// ─── conanfile.txt parsing ───────────────────────────────────

function parseConanfileTxt(
  filePath: string,
  sourceCode: string,
  _projectRoot: string
): ParsedFile {
  const symbols: SymbolNode[] = [];
  const lines = sourceCode.split('\n');
  let inRequires = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    const lineNum = i + 1;

    if (line === '[requires]') {
      inRequires = true;
      continue;
    }
    if (line.startsWith('[') && line.endsWith(']')) {
      inRequires = false;
      continue;
    }

    if (inRequires && line.length > 0) {
      // fmt/10.1.1 or boost/1.83.0
      symbols.push({
        id: `${filePath}::dep:${line}`,
        name: line,
        kind: 'import',
        filePath,
        startLine: lineNum,
        endLine: lineNum,
        exported: false,
      });
    }
  }

  return { filePath, symbols, edges: [] };
}

// ─── vcpkg.json parsing ─────────────────────────────────────

function parseVcpkgJson(
  filePath: string,
  sourceCode: string,
  _projectRoot: string
): ParsedFile {
  const symbols: SymbolNode[] = [];

  try {
    const vcpkg = JSON.parse(sourceCode);
    if (vcpkg.dependencies && Array.isArray(vcpkg.dependencies)) {
      for (let i = 0; i < vcpkg.dependencies.length; i++) {
        const dep = vcpkg.dependencies[i];
        const name = typeof dep === 'string' ? dep : dep.name || '';
        if (name) {
          symbols.push({
            id: `${filePath}::dep:${name}`,
            name,
            kind: 'import',
            filePath,
            startLine: 1,
            endLine: 1,
            exported: false,
          });
        }
      }
    }
  } catch {
    // Invalid JSON — ignore
  }

  return { filePath, symbols, edges: [] };
}

// ─── Helpers ──────────────────────────────────────────────────

function resolveIncludePath(includePath: string, currentFile: string, projectRoot: string): string[] {
  const currentFileAbs = join(projectRoot, currentFile);
  const currentDir = dirname(currentFileAbs);

  const possibleFiles = [
    join(currentDir, includePath),
    join(projectRoot, includePath),
    join(projectRoot, 'include', includePath),
    join(projectRoot, 'src', includePath),
  ];

  const resolvedFiles: string[] = [];

  for (const absPath of possibleFiles) {
    if (existsSync(absPath)) {
      const relPath = canonicalPath(absPath, projectRoot);
      if (!resolvedFiles.includes(relPath)) {
        resolvedFiles.push(relPath);
      }
    }
  }

  return resolvedFiles;
}

function resolveSymbol(name: string, context: Context): string | null {
  if (context.imports.has(name)) {
    return context.imports.get(name) || null;
  }

  const currentFileId = `${context.filePath}::${name}`;
  if (context.symbols.find(s => s.id === currentFileId)) {
    return currentFileId;
  }

  if (context.currentClass) {
    const classMethodId = `${context.filePath}::${context.currentClass}.${name}`;
    if (context.symbols.find(s => s.id === classMethodId)) {
      return classMethodId;
    }
  }

  const activeScope = context.currentScope[context.currentScope.length - 1];
  let owner = activeScope === context.currentNamespace
    ? activeScope
    : activeScope?.includes('.')
      ? activeScope.slice(0, activeScope.lastIndexOf('.'))
      : context.currentNamespace;
  while (owner) {
    const scopedId = `${context.filePath}::${owner}.${name}`;
    if (context.symbols.find(s => s.id === scopedId)) {
      return scopedId;
    }
    const dot = owner.lastIndexOf('.');
    owner = dot >= 0 ? owner.slice(0, dot) : null;
  }

  return null;
}

function hasStorageClass(node: Parser.SyntaxNode, className: string, context: Context): boolean {
  for (const child of node.children) {
    if (child && child.type === 'storage_class_specifier') {
      if (nodeText(child, context) === className) {
        return true;
      }
    }
  }
  return false;
}

function hasAccessSpecifier(node: Parser.SyntaxNode, specifier: string, context: Context): boolean {
  // Walk back through siblings to find the most recent access_specifier
  const parent = node.parent;
  if (!parent) return false;

  let lastAccess = '';
  for (const child of parent.children) {
    if (!child) continue;
    if (child.type === 'access_specifier') {
      lastAccess = nodeText(child, context).replace(':', '').trim();
    }
    if (child === node) break;
  }

  return lastAccess === specifier;
}

/** `operator==` and `~Value` without the spaces that can be in them. */
function functionNameOf(node: Parser.SyntaxNode, context: Context): string {
  const text = nodeText(node, context).replace(/<[^<>]*>$/, match => node.type === 'operator_name' ? match : '');
  if (!/^(?:operator\b|~)/.test(text)) return text;
  return text.replace(/\s+/g, ' ').replace(/ ?([^\w ]+) ?/g, '$1').trim();
}

/** `Value::Key` in `Value::Key::~Key() {}`. */
function scopeBefore(node: Parser.SyntaxNode, context: Context): string | null {
  const parts: string[] = [];
  for (let at = node.parent; at; at = at.parent) {
    if (at.type === 'template_function') continue;
    if (at.type !== 'qualified_identifier') break;
    const scope = at.childForFieldName('scope');
    // In `int MACRO main()` the parser puts in the `::` itself.
    if (scope && at.text.includes('::')) parts.unshift(nodeText(scope, context).replace(/<[\s\S]*>/, '').trim());
  }
  return parts.length ? parts.join('.').replace(/::/g, '.') : null;
}

function extractFunctionName(declarator: Parser.SyntaxNode): Parser.SyntaxNode | null {
  if (declarator.type === 'identifier' || declarator.type === 'field_identifier') {
    return declarator;
  }

  if (declarator.type === 'function_declarator') {
    const innerDeclarator = declarator.childForFieldName('declarator');
    if (innerDeclarator) {
      return extractFunctionName(innerDeclarator);
    }
  }

  if (declarator.type === 'pointer_declarator' || declarator.type === 'reference_declarator') {
    // The grammar gives what follows `&` no field name.
    const innerDeclarator = declarator.childForFieldName('declarator') ?? declarator.namedChild(declarator.namedChildCount - 1);
    if (innerDeclarator) {
      return extractFunctionName(innerDeclarator);
    }
  }

  if (declarator.type === 'qualified_identifier' || declarator.type === 'template_function') {
    const nameNode = declarator.childForFieldName('name');
    if (nameNode) {
      return extractFunctionName(nameNode);
    }
  }

  if (declarator.type === 'destructor_name') {
    return declarator;
  }

  if (declarator.type === 'operator_cast') {
    return declarator;
  }

  if (declarator.type === 'operator_name') {
    return declarator;
  }

  for (const child of declarator.children) {
    if (child && (child.type === 'identifier' || child.type === 'field_identifier')) {
      return child;
    }
  }

  return null;
}

function extractIdentifierFromDeclarator(declarator: Parser.SyntaxNode, context: Context): string | null {
  // In `table[kRows][kColumns]` the names between the brackets are sizes.
  // In `(*done)(int) = finish` the name comes before the `=`.
  if (['array_declarator', 'init_declarator', 'function_declarator'].includes(declarator.type)) {
    const inner = declarator.childForFieldName('declarator');
    return inner && extractIdentifierFromDeclarator(inner, context);
  }

  if (declarator.type === 'identifier') {
    return nodeText(declarator, context);
  }

  if (declarator.type === 'type_identifier') {
    return nodeText(declarator, context);
  }

  const identifierNode = findChildByType(declarator, 'identifier');
  if (identifierNode) {
    return nodeText(identifierNode, context);
  }

  const typeIdNode = findChildByType(declarator, 'type_identifier');
  if (typeIdNode) {
    return nodeText(typeIdNode, context);
  }

  for (const child of declarator.children) {
    if (child) {
      const name = extractIdentifierFromDeclarator(child, context);
      if (name) return name;
    }
  }

  return null;
}

function extractTypeName(node: Parser.SyntaxNode, context: Context): string | null {
  const text = nodeText(node, context).trim();
  if (!text || text === ':' || text === ',') return null;

  // Strip access specifier: public Base → Base
  const accessStripped = text.replace(/^(?:public|protected|private|virtual)\s+/g, '');

  // Strip template parameters: vector<int> → vector
  const angleBracketIdx = accessStripped.indexOf('<');
  const name = angleBracketIdx > 0 ? accessStripped.substring(0, angleBracketIdx) : accessStripped;

  // Strip namespace prefix: std::vector → vector
  const colonIdx = name.lastIndexOf('::');
  return colonIdx >= 0 ? name.substring(colonIdx + 2) : name;
}

function containsType(node: Parser.SyntaxNode, type: string): boolean {
  if (node.type === type) return true;
  for (const child of node.children) {
    if (child && containsType(child, type)) return true;
  }
  return false;
}

function findChildByType(node: Parser.SyntaxNode, type: string): Parser.SyntaxNode | null {
  for (const child of node.children) {
    if (child && child.type === type) return child;
  }
  return null;
}

function nodeText(node: Parser.SyntaxNode, context: Context): string {
  return context.sourceCode.substring(node.startIndex, node.endIndex);
}

function getCurrentSymbolId(context: Context): string | null {
  if (context.currentScope.length === 0) return null;
  return `${context.filePath}::${context.currentScope[context.currentScope.length - 1]}`;
}

// Export as LanguageParser interface
export const cppParser: LanguageParser = {
  name: 'cpp',
  extensions: [
    '.cpp', '.cc', '.cxx', '.c++',
    '.hpp', '.hh', '.hxx', '.h++',
    '.inl', '.ipp',
    'CMakeLists.txt', 'conanfile.txt', 'vcpkg.json',
  ],
  parseFile: parseCppFile,
};
