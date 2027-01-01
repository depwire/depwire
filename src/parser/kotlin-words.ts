/**
 * Newer Kotlin words that the grammar doesn't know make it lose the class around them:
 * `fun interface`, `actual constructor`, `0..<size`. Spaces take their place, so that
 * every other word stays where it was.
 */
const MODIFIERS = 'public|private|protected|internal|open|abstract|final|sealed|data|enum|inner|value|inline|infix|operator|suspend|tailrec|external|override|const|lateinit|annotation|companion|vararg';
const SHARED = new RegExp(`\\b(?:actual|expect)(?=\\s+(?:${MODIFIERS}|class|interface|object|fun|val|var|constructor|typealias)\\b)`, 'g');

/** `internal constructor` on the line after the name of the class. */
const CONSTRUCTOR = /(\bclass\s+\w+(?:<[^{}()]*>)?)((?:\s|\/\/[^\n]*\n|\/\*(?:[^*]|\*(?!\/))*\*\/)*\n(?:\s|\/\/[^\n]*\n)*)((?:@\w+\s+)*(?:(?:public|private|protected|internal)\s+)?constructor)(?=\s*\()/g;

/** In `class A(x: X) : Base by x {` the braces look like a block for x. */
const DELEGATE = /((?:\)|\bclass\s+\w+(?:<[^{}()]*>)?)\s*:[^{}=]{1,400}?\b)(by\s+[\w.]+(?:\([^(){}]*\))?)(?=\s*\{)/g;

export function hideKotlinWords(source: string): string {
  return source.replace(SHARED, '      ').replace(CONSTRUCTOR, (_all, head: string, space: string, words: string) => head + space + words.replace(/\S/g, ' ')).replace(DELEGATE, (_all, head: string, words: string) => head + words.replace(/\S/g, ' ')).replace(/\bfun(?=\s+interface\b)/g, '   ').replace(/\.\.</g, '.. ');
}
