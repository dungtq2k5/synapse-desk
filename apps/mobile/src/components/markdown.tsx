import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm as gfmSyntax } from 'micromark-extension-gfm';
import { useMemo, type ReactNode } from 'react';
import { Linking, ScrollView, View } from 'react-native';
import { Text } from '@/components/ui/text';
import { cn } from '@/lib/utils';

// The syntax tree's node types, read off the parser's own result.
type Block = ReturnType<typeof fromMarkdown>['children'][number];
type Inline = Extract<Block, { type: 'paragraph' }>['children'][number];

/** The only URLs that become links; anything else stays as its text. */
const LINKABLE = /^(https?:|mailto:)/i;

/**
 * Markdown as the web renders it, on React Native: agents' replies and the
 * AI's messages. End users' messages are never passed here; they stay plain
 * text. Text takes its color and size from the surface around it
 * (`TextClassContext`).
 *
 * **No raw HTML, ever:** HTML in a message shows as the text it is. No images
 * either (an image is its alt text), and links only to `http(s)` and
 * `mailto`, opened outside the app. Headings read as strong body text.
 *
 * With `gfm`, as the web's article reader has it: tables (scrolling sideways,
 * each column one width), strikethrough and task lists.
 *
 * @example <Markdown>{message.content}</Markdown>
 * @example <Markdown gfm>{block.contentText}</Markdown>
 */
export function Markdown({
  children,
  gfm = false,
}: {
  children: string;
  gfm?: boolean;
}) {
  const tree = useMemo(
    () =>
      gfm
        ? fromMarkdown(children, {
            extensions: [gfmSyntax()],
            mdastExtensions: [gfmFromMarkdown()],
          })
        : fromMarkdown(children),
    [children, gfm],
  );
  return <View className="gap-2">{blocks(tree)}</View>;
}

function blocks(parent: { children: Block[] }): ReactNode[] {
  return parent.children.map((node, index) => block(node, index));
}

function block(node: Block, key: number): ReactNode {
  switch (node.type) {
    case 'paragraph':
      return <Text key={key}>{inlines(node)}</Text>;
    case 'heading':
      return (
        <Text key={key} className="font-semibold">
          {inlines(node)}
        </Text>
      );
    case 'list':
      return (
        <View key={key} className="gap-1">
          {node.children.map((item, index) => (
            <View key={index} className="flex-row gap-2 pl-1">
              <Text>
                {typeof item.checked === 'boolean'
                  ? item.checked
                    ? '☑'
                    : '☐'
                  : node.ordered
                    ? `${(node.start ?? 1) + index}.`
                    : '•'}
              </Text>
              <View className="min-w-0 flex-1 gap-1">{blocks(item)}</View>
            </View>
          ))}
        </View>
      );
    case 'blockquote':
      return (
        <View key={key} className="gap-2 border-l-2 border-border pl-3">
          {blocks(node)}
        </View>
      );
    case 'code':
      return (
        <View key={key} className="rounded-md bg-muted p-3">
          <Text className="font-mono text-[13px] text-foreground">
            {node.value}
          </Text>
        </View>
      );
    case 'table':
      return (
        <ScrollView key={key} horizontal>
          <View className="rounded-md border border-border">
            {node.children.map((row, rowIndex) => (
              <View
                key={rowIndex}
                className={cn(
                  'flex-row',
                  rowIndex > 0 && 'border-t border-border',
                )}
              >
                {row.children.map((cell, cellIndex) => (
                  <View
                    key={cellIndex}
                    className={cn(
                      'w-40 px-2 py-1.5',
                      cellIndex > 0 && 'border-l border-border',
                    )}
                  >
                    <Text className={cn(rowIndex === 0 && 'font-semibold')}>
                      {inlines(cell)}
                    </Text>
                  </View>
                ))}
              </View>
            ))}
          </View>
        </ScrollView>
      );
    case 'footnoteDefinition':
      return null;
    case 'thematicBreak':
      return <View key={key} className="h-px bg-border" />;
    case 'html':
      return <Text key={key}>{node.value}</Text>;
    case 'definition':
      return null;
    default:
      // Anything else that can stand alone is inline content in a paragraph.
      return <Text key={key}>{inline(node, 0)}</Text>;
  }
}

function inlines(parent: { children: (Block | Inline)[] }): ReactNode[] {
  return parent.children.map((node, index) => inline(node, index));
}

function inline(node: Block | Inline, key: number): ReactNode {
  switch (node.type) {
    case 'text':
    case 'html':
      return node.value;
    case 'strong':
      return (
        <Text key={key} className="font-semibold">
          {inlines(node)}
        </Text>
      );
    case 'delete':
      return (
        <Text key={key} className="line-through">
          {inlines(node)}
        </Text>
      );
    case 'footnoteReference':
      return `[${node.label ?? node.identifier}]`;
    case 'emphasis':
      return (
        <Text key={key} className="italic">
          {inlines(node)}
        </Text>
      );
    case 'inlineCode':
      return (
        <Text key={key} className="font-mono text-[13px]">
          {node.value}
        </Text>
      );
    case 'break':
      return '\n';
    case 'link': {
      const url = node.url;
      if (!LINKABLE.test(url)) return <Text key={key}>{inlines(node)}</Text>;
      return (
        <Text
          key={key}
          role="link"
          className="text-primary underline"
          onPress={() => void Linking.openURL(url)}
        >
          {inlines(node)}
        </Text>
      );
    }
    case 'image':
    case 'imageReference':
      return node.alt ?? '';
    default:
      return 'children' in node ? <Text key={key}>{inlines(node)}</Text> : null;
  }
}
