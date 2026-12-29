const accent = "var(--oc-brand-orange, #ff6a4a)";

function timing(start: number, duration: number) {
  return { animationDelay: `${start}ms`, animationDuration: `${duration}ms` };
}

/** Centerlines traced in the original 1024 × 1024 src-tauri/icons/app-icon.png coordinates. */
export function OciraMark({ animated = false }: { animated?: boolean }) {
  return (
    <svg className="oc-wordmark" data-animated={animated} viewBox="58 290 912 430"
      role="img" aria-label="Ocira" fill="none" stroke="currentColor"
      strokeWidth="42" strokeLinecap="round" strokeLinejoin="round">
      <path pathLength="1" style={timing(0, 290)}
        d="M208 403 C195 397 185 390 170 391.5 C134 395 120 406 101.5 433
           C89.5 450 87 462 86.5 493 C86 516 90.5 526 101 553 C107 570 122 587 136 598
           C146.5 606.5 164 611 178 611.5 C201.5 613 219 599.5 235 581 C247 567 250 549 255 529
           C258.5 514 257 499 255.5 481 C254.5 458.5 249.5 447.5 239.5 430.5 C228.5 409 211.5 397 187.5 390.5" />
      <circle cx="144.5" cy="482" r="11.5" fill="currentColor" stroke="none" style={timing(293, 62)} />
      <circle cx="201.5" cy="482" r="11.5" fill="currentColor" stroke="none" style={timing(338, 62)} />
      <path pathLength="1" strokeWidth="13" style={timing(390, 92)}
        d="M146.5 511 C155.5 535 190 536 199.5 511" />
      <path pathLength="1" style={timing(490, 214)}
        d="M476 424.5 C461 407.5 447.5 397.5 431 392.5 C412 386.5 399.5 390.5 380 405
           C359.5 420 352 428.5 338.5 458 C329.5 478 327.5 487 333 519 C336.5 543 347.5 570.5 360.5 589.5
           C379 612.5 398.5 617.5 424 612 C446 607.5 460 601 473.5 585.5" />
      <path pathLength="1" style={timing(723, 116)}
        d="M552.5 386 C548.5 414 551 423 550.5 450 C549.5 483 553.5 481 548.5 519
           C546 538 546 551 544 566 C542.5 582 541.5 597 543 611.5" />
      <path pathLength="1" style={timing(860, 115)}
        d="M619.5 389 C623 420.5 622.5 426 621 464.5 C621.5 492 618.5 495 622 520
           C624.5 541 624 551 626 571 C628 591 628.5 602 627.5 615.5" />
      <path pathLength="1" style={timing(982, 104)}
        d="M621.5 451.5 C619.5 427.5 632.5 406 647 396 C664 384 682 383.5 701 393.5" />
      <path pathLength="1" style={timing(1100, 252)}
        d="M884 402.5 C854.5 390 832 386.5 808.5 405 C784 425.5 777.5 447 768.5 481
           C762 505 762 517 769.5 542.5 C776.5 564.5 785.5 576 804.5 593.5 C826 614 845 618 867 611
           C890 602.5 904 587 921 562.5 C942.5 532 941 489.5 927 451.5 C913 424.5 905 405 883.5 398" />
      <path pathLength="1" style={timing(1357, 112)}
        d="M942 392.5 C943.5 416 939.5 434 939.5 460.5 C933.5 482 938 502 935.5 529
           C933.5 564.5 939.5 581 933.5 615.5" />
      <circle cx="551.5" cy="320" r="24" fill={accent} stroke="none" style={timing(1500, 96)} />
      <path pathLength="1" stroke={accent} strokeWidth="30" style={timing(1610, 310)}
        d="M120.5 680 C156 684 192.5 691 218 693 C246 691 267 692.5 297 691.5
           C327 691.5 324 696 369 697 C399 700 411 696 442 694 C458 694 473 693 491.5 693
           C516 694 517 697 557 694 C600.5 693 603 686.5 650 686.5 C684 684.5 695 687.5 710.5 687
           C736 685 737 684 761 682 C794 678.5 796.5 675.5 823.5 676 C856 675.5 882 677.5 904 675.5" />
    </svg>
  );
}
