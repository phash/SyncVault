import React from 'react';

export interface CardProps {
  children: React.ReactNode;
  className?: string;
  hoverable?: boolean;
}

const cardBaseStyle: React.CSSProperties = {
  background: 'var(--sv-gradient-card)',
  border: '1px solid var(--sv-border-subtle)',
  borderRadius: 'var(--sv-radius-md)',
  boxShadow: 'var(--sv-shadow-sm)',
  padding: 'var(--sv-space-4)',
  fontFamily: 'var(--sv-font-family)',
  transition: `box-shadow var(--sv-duration-normal) var(--sv-ease-standard), background var(--sv-duration-normal) var(--sv-ease-standard)`,
};

export function Card({
  children,
  className,
  hoverable = false,
}: CardProps): React.JSX.Element {
  const [hovered, setHovered] = React.useState(false);

  const style: React.CSSProperties = {
    ...cardBaseStyle,
    ...(hoverable && hovered
      ? {
          boxShadow: 'var(--sv-shadow-md)',
          background: 'var(--sv-surface-card-hover)',
        }
      : undefined),
  };

  return (
    <div
      className={className}
      style={style}
      data-hoverable={hoverable || undefined}
      onMouseEnter={hoverable ? () => setHovered(true) : undefined}
      onMouseLeave={hoverable ? () => setHovered(false) : undefined}
    >
      {children}
    </div>
  );
}
