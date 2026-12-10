import React from 'react';

export type OmniDropLogoVariant = 'full' | 'horizontal' | 'emblem';

export interface OmniDropLogoProps {
  variant?: OmniDropLogoVariant;
  showBackground?: boolean;
  className?: string;
  title?: string;
}

const COLORS = {
  background: '#111214',
  accent: '#FD4C1A',
  foreground: '#FFFFFF',
} as const;

// Rounded equilateral play triangle + negative-space download shaft + 45-deg chevron
// Rendered as a single evenodd path so negative-space cutouts work without mask IDs or filters.
const EMBLEM_FOREGROUND_PATH = [
  'M 430.5 345.98 A 15 15 0 0 1 453 332.99',
  'L 606.67 421.71 A 15 15 0 0 1 606.67 447.69',
  'L 453 536.41 A 15 15 0 0 1 430.5 523.42 Z',
  'M 502.7 435.5 H 520.3 V 497.55 L 502.7 507.72 Z',
  'M 463.8 508.2 L 475.5 496.5 L 511.5 532.5 L 547.5 496.5 L 559.2 508.2 L 511.5 556 Z',
].join(' ');

// Pure vector outlines for the "OmniDrop" wordmark matching the reference typography & spacing.
const WORDMARK_PATHS = [
  // O
  'M 228.7 720.5 A 43.8 43.8 0 1 0 316.3 720.5 A 43.8 43.8 0 1 0 228.7 720.5 Z ' +
    'M 246.3 720.5 A 26.2 28 0 1 1 298.7 720.5 A 26.2 28 0 1 1 246.3 720.5 Z',
  // m
  'M 327 701 H 342.5 V 708.5 C 346.2 702.6 352 700 359.5 700 C 368 700 374.5 703.5 377.8 709.5 ' +
    'C 382.2 703 389 700 397.5 700 C 410.5 700 419 708.5 419 723 V 763 H 402.5 V 725.5 ' +
    'C 402.5 717.5 398.5 713.2 392 713.2 C 385.5 713.2 381.2 717.8 381.2 725.8 V 763 H 365 V 725.5 ' +
    'C 365 717.5 361 713.2 354.5 713.2 C 347.8 713.2 343.5 717.8 343.5 725.8 V 763 H 327 Z',
  // n
  'M 432 701 H 447.8 V 708.5 C 451.8 702.6 458 700 465.5 700 C 478.8 700 487 708.8 487 723.5 ' +
    'V 763 H 470.5 V 726 C 470.5 717.5 466 713.2 459.2 713.2 C 452.2 713.2 448.2 718 448.2 726.5 ' +
    'V 763 H 432 Z',
  // i
  'M 499.5 678 H 516.5 V 694.5 H 499.5 Z M 499.5 701 H 516.5 V 763 H 499.5 Z',
  // D
  'M 530 678.5 H 557.5 C 584.5 678.5 602 694.8 602 720.5 C 602 746.2 584.5 762.5 557.5 762.5 H 530 Z ' +
    'M 547.5 693.5 V 747.5 H 556.8 C 574.5 747.5 584.5 737 584.5 720.5 C 584.5 704 574.5 693.5 556.8 693.5 Z',
  // r
  'M 612 701 H 627.8 V 709.5 C 631 703.2 636.5 700 643.5 700 C 645.2 700 646.5 700.2 647.5 700.5 ' +
    'V 715.5 C 645.8 715.2 644.2 715 642.5 715 C 633.2 715 628.5 720.5 628.5 730.8 V 763 H 612 Z',
  // o
  'M 652 732 A 32.5 32 0 1 0 717 732 A 32.5 32 0 1 0 652 732 Z ' +
    'M 668.7 732 A 15.8 17.2 0 1 1 700.3 732 A 15.8 17.2 0 1 1 668.7 732 Z',
  // p
  'M 728 701 H 743.8 V 708.2 C 748.5 702.6 755.5 700 763.5 700 C 780.5 700 793 713.5 793 732 ' +
    'C 793 750.5 780.5 764 763.5 764 C 755.5 764 748.5 761.2 744.2 756 V 785.5 H 728 Z ' +
    'M 760.2 714 C 750.8 714 744.2 721.2 744.2 732 C 744.2 742.8 750.8 750 760.2 750 ' +
    'C 769.8 750 776.2 742.8 776.2 732 C 776.2 721.2 769.8 714 760.2 714 Z',
].join(' ');

export const OmniDropLogo: React.FC<OmniDropLogoProps> = ({
  variant = 'full',
  showBackground,
  className = '',
  title = 'OmniDrop',
}) => {
  const renderBackground = showBackground ?? variant === 'full';

  if (variant === 'emblem') {
    return (
      <svg
        xmlns="http://www.w3.org/2000/svg"
        viewBox="308 231 407 407"
        fill="none"
        role="img"
        aria-label={title}
        className={className}
      >
        {renderBackground && (
          <rect x="308" y="231" width="407" height="407" fill={COLORS.background} />
        )}
        <circle cx="511.5" cy="434.5" r="191.5" fill={COLORS.accent} />
        <path
          d={EMBLEM_FOREGROUND_PATH}
          fill={COLORS.foreground}
          fillRule="evenodd"
        />
      </svg>
    );
  }

  if (variant === 'horizontal') {
    return (
      <svg
        xmlns="http://www.w3.org/2000/svg"
        viewBox="0 0 1580 400"
        fill="none"
        role="img"
        aria-label={title}
        className={className}
      >
        {renderBackground && (
          <rect width="1580" height="400" fill={COLORS.background} />
        )}
        <g transform="translate(-312, -234.5)">
          <circle cx="511.5" cy="434.5" r="191.5" fill={COLORS.accent} />
          <path
            d={EMBLEM_FOREGROUND_PATH}
            fill={COLORS.foreground}
            fillRule="evenodd"
          />
        </g>
        <g transform="translate(46, -1171) scale(1.9)">
          <path
            d={WORDMARK_PATHS}
            fill={COLORS.foreground}
            fillRule="evenodd"
          />
        </g>
      </svg>
    );
  }

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 1024 1024"
      fill="none"
      role="img"
      aria-label={title}
      className={className}
    >
      {renderBackground && (
        <rect width="1024" height="1024" fill={COLORS.background} />
      )}
      <circle cx="511.5" cy="434.5" r="191.5" fill={COLORS.accent} />
      <path
        d={EMBLEM_FOREGROUND_PATH}
        fill={COLORS.foreground}
        fillRule="evenodd"
      />
      <path
        d={WORDMARK_PATHS}
        fill={COLORS.foreground}
        fillRule="evenodd"
      />
    </svg>
  );
};
