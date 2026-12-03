import { useEffect, useRef } from 'react';
import { Typography } from 'antd';

interface HighlightedTextProps {
  text: string;
  quote?: string | null;
  className?: string;
}

/**
 * 在纯文本中定位 quote 并高亮首处匹配；用于核验证据对照。
 */
export function HighlightedText({
  text,
  quote,
  className,
}: HighlightedTextProps) {
  const markRef = useRef<HTMLElement | null>(null);
  const needle = (quote || '').trim();
  const parts = splitByQuote(text, needle);

  useEffect(() => {
    if (!markRef.current) return;
    markRef.current.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [text, needle]);

  if (!text.trim()) {
    return (
      <Typography.Text type="secondary">无可对照文本</Typography.Text>
    );
  }

  if (!parts) {
    return (
      <div className={className}>
        {needle ? (
          <Typography.Text type="warning" className="text-12px! mb-8px block">
            未在正文中定位到当前摘录
          </Typography.Text>
        ) : null}
        <pre className="m-0 whitespace-pre-wrap break-words text-13px leading-22px font-sans">
          {text}
        </pre>
      </div>
    );
  }

  return (
    <div className={className}>
      <pre className="m-0 whitespace-pre-wrap break-words text-13px leading-22px font-sans">
        {parts.before}
        <mark ref={markRef} className="verify-quote-mark">
          {parts.match}
        </mark>
        {parts.after}
      </pre>
    </div>
  );
}

function splitByQuote(
  text: string,
  quote: string,
): { before: string; match: string; after: string } | null {
  if (!quote) return null;
  let idx = text.indexOf(quote);
  let match = quote;
  if (idx < 0) {
    const lowerText = text.toLowerCase();
    const lowerQuote = quote.toLowerCase();
    idx = lowerText.indexOf(lowerQuote);
    if (idx < 0) return null;
    match = text.slice(idx, idx + quote.length);
  }
  return {
    before: text.slice(0, idx),
    match,
    after: text.slice(idx + match.length),
  };
}
