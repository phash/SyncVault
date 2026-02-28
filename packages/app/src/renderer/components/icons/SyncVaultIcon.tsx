// ---------------------------------------------------------------------------
// SyncVault — Logo Icon (inline SVG)
// Shield with sync arrows — used in the titlebar and other branding areas.
// ---------------------------------------------------------------------------

import React from 'react';

interface SyncVaultIconProps {
  className?: string;
  'aria-hidden'?: boolean | 'true' | 'false';
  width?: number;
  height?: number;
}

export function SyncVaultIcon({
  className,
  'aria-hidden': ariaHidden,
  width = 20,
  height = 20,
}: SyncVaultIconProps): React.JSX.Element {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      width={width}
      height={height}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden={ariaHidden}
    >
      {/* Shield */}
      <path d="M12 2 L20 5.5 L20 11 C20 16 16 20 12 22 C8 20 4 16 4 11 L4 5.5 Z" />
      {/* Sync arrows */}
      <path d="M9 12 A3 3 0 0 1 15 12" />
      <polyline points="15,10 15,12 13,12" />
      <path d="M15 14 A3 3 0 0 1 9 14" />
      <polyline points="9,16 9,14 11,14" />
    </svg>
  );
}
