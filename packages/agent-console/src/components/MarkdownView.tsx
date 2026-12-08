import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize';

const sanitizeSchema = {
  ...defaultSchema,
  tagNames: [...(defaultSchema.tagNames ?? []), 'img', 'video', 'source'],
  attributes: {
    ...defaultSchema.attributes,
    img: [
      ...(defaultSchema.attributes?.img ?? []),
      'src',
      'alt',
      'title',
      'width',
      'height',
      'className',
      'style',
    ],
    a: [
      ...(defaultSchema.attributes?.a ?? []),
      'href',
      'title',
      'target',
      'rel',
    ],
    code: [...(defaultSchema.attributes?.code ?? []), 'className'],
  },
};

interface MarkdownViewProps {
  content: string;
  className?: string;
}

/** 渲染 Markdown / 语雀导出 HTML 片段（含图片） */
export function MarkdownView({ content, className }: MarkdownViewProps) {
  if (!content.trim()) {
    return null;
  }

  return (
    <div className={`md-preview ${className ?? ''}`}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[rehypeRaw, [rehypeSanitize, sanitizeSchema]]}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}
