#!/usr/bin/env python3
"""Generate TBoat ink wash skin tokens: rewrites the default (harbor)
light/dark blocks in tokens.css and emits skins.css with every other skin,
verifying WCAG AA contrast (>= 4.5:1; primary ink >= 7.0:1) across canvas,
card, rail, and active surfaces."""
import os

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(HERE, '..', 'src')

NEUTRALS = {
    'harbor': dict(
        L=dict(
            canvas='#f5f9f8', rail='#e7efef', card='#eff5f4', recessed='#ecf3f3',
            elevated='#fcfffe', subtle='#e3eded', hover='rgba(29, 48, 53, 0.05)',
            hairline='#dbe5e5', control='#cad7d7', strong='#a8bdbf',
            ink1='#1d3035', ink2='#435960', ink3='#56696d',
            switch_off='#c8d6d6', shadow='29, 48, 53', glass='rgba(252, 255, 254, 0.96)'
        ),
        D=dict(
            canvas='#152023', rail='#10191c', card='#1c292d', recessed='#131d20',
            elevated='#213135', subtle='#28383d', hover='rgba(232, 241, 239, 0.065)',
            line='232, 241, 239', ink1='#e8f1ef', ink2='#b3c8cc', ink3='#9fb6bb',
            switch_off='#394c51', thumb_off='#9bb5b9', glass='rgba(33, 49, 53, 0.96)'
        ),
    ),
    'iris': dict(
        L=dict(
            canvas='#f8f7fb', rail='#eeeaf3', card='#f3f1f7', recessed='#f2eff6',
            elevated='#fefcff', subtle='#eae6f1', hover='rgba(43, 39, 60, 0.05)',
            hairline='#e3dfea', control='#d5cfe1', strong='#b9b0cb',
            ink1='#2b273c', ink2='#554f69', ink3='#655e76',
            switch_off='#d5cfe2', shadow='43, 39, 60', glass='rgba(254, 252, 255, 0.96)'
        ),
        D=dict(
            canvas='#1c1b27', rail='#15141f', card='#242332', recessed='#191824',
            elevated='#2b2939', subtle='#333044', hover='rgba(241, 237, 248, 0.065)',
            line='241, 237, 248', ink1='#f1edf8', ink2='#c3bfd7', ink3='#b0a9c6',
            switch_off='#49455e', thumb_off='#b2aac7', glass='rgba(43, 41, 57, 0.96)'
        ),
    ),
    'coral': dict(
        L=dict(
            canvas='#fdf8f4', rail='#f5eae2', card='#f9f1eb', recessed='#f7eee7',
            elevated='#fffdf9', subtle='#f2e6dd', hover='rgba(57, 39, 31, 0.05)',
            hairline='#ebdfd6', control='#dfcec3', strong='#c8ad9c',
            ink1='#39271f', ink2='#634d43', ink3='#765f54',
            switch_off='#dfcfc1', shadow='57, 39, 31', glass='rgba(255, 253, 249, 0.96)'
        ),
        D=dict(
            canvas='#251c19', rail='#1c1513', card='#2e231f', recessed='#211916',
            elevated='#392a25', subtle='#43312a', hover='rgba(251, 240, 233, 0.065)',
            line='251, 240, 233', ink1='#fbf0e9', ink2='#dcc2b6', ink3='#c2a99c',
            switch_off='#57423a', thumb_off='#c0a594', glass='rgba(57, 42, 37, 0.96)'
        ),
    ),
    'rose': dict(
        L=dict(
            canvas='#fcf7f8', rail='#f3e8ec', card='#f8f0f3', recessed='#f6edf1',
            elevated='#fffbfd', subtle='#f0e4e9', hover='rgba(54, 34, 45, 0.05)',
            hairline='#ebdde3', control='#dfccd5', strong='#c4abb7',
            ink1='#36222d', ink2='#634a55', ink3='#715b64',
            switch_off='#dfcdd5', shadow='54, 34, 45', glass='rgba(255, 251, 253, 0.96)'
        ),
        D=dict(
            canvas='#241b20', rail='#1d1419', card='#2e2228', recessed='#21171d',
            elevated='#372a31', subtle='#41303a', hover='rgba(248, 239, 243, 0.065)',
            line='248, 239, 243', ink1='#f8eff3', ink2='#d8becb', ink3='#bfa6b3',
            switch_off='#55404c', thumb_off='#c0a8b4', glass='rgba(55, 42, 49, 0.96)'
        ),
    ),
    'terracotta': dict(
        L=dict(
            canvas='#faf6f0', rail='#efe7dc', card='#f5efe7', recessed='#f4ece3',
            elevated='#fffbf6', subtle='#ede3d7', hover='rgba(50, 39, 30, 0.05)',
            hairline='#e8dcd0', control='#dbccbb', strong='#c4ad99',
            ink1='#32271e', ink2='#604e41', ink3='#705f52',
            switch_off='#d9caba', shadow='50, 39, 30', glass='rgba(255, 251, 246, 0.96)'
        ),
        D=dict(
            canvas='#241e1a', rail='#1b1714', card='#2d2621', recessed='#201a17',
            elevated='#362c26', subtle='#3e342d', hover='rgba(243, 235, 225, 0.065)',
            line='243, 235, 225', ink1='#f3ebe1', ink2='#d5c2b1', ink3='#bba999',
            switch_off='#52453a', thumb_off='#b8a797', glass='rgba(54, 44, 38, 0.96)'
        ),
    ),
    'pine': dict(
        L=dict(
            canvas='#f5f9f5', rail='#e6efe9', card='#eef5ef', recessed='#ecf2ed',
            elevated='#fbfffb', subtle='#e2ede6', hover='rgba(32, 51, 43, 0.05)',
            hairline='#dce6dd', control='#c9d9cd', strong='#a5bdaf',
            ink1='#20332b', ink2='#44594e', ink3='#58695f',
            switch_off='#cad8d0', shadow='32, 51, 43', glass='rgba(251, 255, 251, 0.96)'
        ),
        D=dict(
            canvas='#15211d', rail='#101915', card='#1c2a24', recessed='#111d18',
            elevated='#22322a', subtle='#293b32', hover='rgba(232, 242, 235, 0.065)',
            line='232, 242, 235', ink1='#e8f2eb', ink2='#b7cec0', ink3='#a0baa9',
            switch_off='#395347', thumb_off='#a3baaa', glass='rgba(34, 50, 42, 0.96)'
        ),
    ),
    'ink': dict(
        L=dict(
            canvas='#f5f7fa', rail='#e8edf4', card='#eff2f7', recessed='#ecf0f5',
            elevated='#fcfdff', subtle='#e3eaf3', hover='rgba(32, 44, 62, 0.05)',
            hairline='#dbe2eb', control='#cbd5e2', strong='#a6b9ce',
            ink1='#202c3e', ink2='#45566e', ink3='#55657a',
            switch_off='#cad5e1', shadow='32, 44, 62', glass='rgba(252, 253, 255, 0.96)'
        ),
        D=dict(
            canvas='#161e2a', rail='#101722', card='#1d2735', recessed='#131b26',
            elevated='#232f3f', subtle='#2a384c', hover='rgba(230, 237, 247, 0.065)',
            line='230, 237, 247', ink1='#e6edf7', ink2='#b8c8df', ink3='#a0b4cf',
            switch_off='#3b4d65', thumb_off='#a2b7d1', glass='rgba(35, 47, 63, 0.96)'
        ),
    ),
    'amber': dict(
        L=dict(
            canvas='#fcf9f0', rail='#f3eddc', card='#f9f4e9', recessed='#f7f1e3',
            elevated='#fffdf6', subtle='#f0e8d7', hover='rgba(54, 44, 27, 0.05)',
            hairline='#e9e0cb', control='#dccfb3', strong='#c5b18b',
            ink1='#362c1b', ink2='#625338', ink3='#726347',
            switch_off='#ded2b7', shadow='54, 44, 27', glass='rgba(255, 253, 246, 0.96)'
        ),
        D=dict(
            canvas='#231f16', rail='#1b1811', card='#2d281d', recessed='#201c14',
            elevated='#353021', subtle='#3e3727', hover='rgba(250, 242, 220, 0.065)',
            line='250, 242, 220', ink1='#faf2dc', ink2='#dbcbab', ink3='#c3b496',
            switch_off='#554931', thumb_off='#c3b398', glass='rgba(53, 48, 33, 0.96)'
        ),
    ),
    'graphite': dict(
        L=dict(
            canvas='#f7f8f8', rail='#e9edef', card='#f1f3f4', recessed='#eff2f3',
            elevated='#fdfefe', subtle='#e6eaed', hover='rgba(37, 44, 51, 0.05)',
            hairline='#dfe4e6', control='#cdd5da', strong='#aebac2',
            ink1='#252c33', ink2='#49545c', ink3='#5e6870',
            switch_off='#cdd6dc', shadow='37, 44, 51', glass='rgba(253, 254, 254, 0.96)'
        ),
        D=dict(
            canvas='#1b1e22', rail='#13171a', card='#22272c', recessed='#171b1f',
            elevated='#2a3036', subtle='#30383d', hover='rgba(236, 239, 242, 0.065)',
            line='236, 239, 242', ink1='#eceff2', ink2='#c0cbd1', ink3='#a6b4bd',
            switch_off='#424d56', thumb_off='#a4b2bb', glass='rgba(42, 48, 54, 0.96)'
        ),
    ),
    # 水墨 — unbleached paper and pine soot, blue-black ink at night.
    'xuan': dict(
        L=dict(
            canvas='#faf9f6', rail='#f2f1ec', card='#f6f5f1', recessed='#f5f4f0',
            elevated='#fffefa', subtle='#eeede7', hover='rgba(32, 39, 36, 0.05)',
            hairline='#e4e3dc', control='#d8d7ce', strong='#b6b8ae',
            ink1='#212724', ink2='#4a514e', ink3='#626862',
            switch_off='#d4d5ce', shadow='34, 40, 36', glass='rgba(255, 254, 250, 0.96)'
        ),
        D=dict(
            canvas='#181d1e', rail='#121718', card='#1e2425', recessed='#161b1c',
            elevated='#232a2b', subtle='#293132', hover='rgba(226, 235, 229, 0.065)',
            line='226, 235, 229', ink1='#f1eee5', ink2='#bec6c2', ink3='#9ba8a4',
            switch_off='#3c4746', thumb_off='#a1aba4', thumb_on='#f4f8fb',
            brand_fg='#ffffff', glass='rgba(35, 42, 43, 0.96)'
        ),
    ),
}

# (name, neutral, light_accent, dark_accent)
# accent = (accent, hover, fg, ink, rgb, grad3, glow2, active_solid, border_active_solid)
SKINS = [
    ('harbor', 'harbor',
     ('#226473', '#184f5e', '#f9ffff', '#164d59', '34, 100, 115', ('#317585', '#226473', '#194e5e'), 'rgba(34, 100, 115, 0.05)', '#dcebed', '#b1cfd3'),
     ('#80c6cf', '#99d3d9', '#0e2227', '#a0dbe0', '128, 198, 207', ('#9dd5d7', '#80c6cf', '#66b0be'), 'rgba(128, 198, 207, 0.05)')),
    ('iris', 'iris',
     ('#63558f', '#504176', '#fdfaff', '#4e407a', '99, 85, 143', ('#73659e', '#63558f', '#514474'), 'rgba(99, 85, 143, 0.05)', '#eae4f4', '#ccc1df'),
     ('#b6a9e2', '#c5baeb', '#1b1336', '#cfc5f5', '182, 169, 226', ('#c5bce7', '#b6a9e2', '#9e8ecb'), 'rgba(182, 169, 226, 0.05)')),
    ('coral', 'coral',
     ('#b4492f', '#983921', '#fffaf5', '#943921', '180, 73, 47', ('#c05438', '#b4492f', '#9b3925'), 'rgba(180, 73, 47, 0.05)', '#f8e5da', '#e7bca6'),
     ('#f19876', '#f7ae8d', '#31160e', '#f9b79d', '241, 152, 118', ('#f2ae8e', '#f19876', '#e08268'), 'rgba(241, 152, 118, 0.05)')),
    ('rose', 'rose',
     ('#9f435e', '#873149', '#fff9fb', '#85334b', '159, 67, 94', ('#af526c', '#9f435e', '#88324a'), 'rgba(159, 67, 94, 0.05)', '#f5e0e7', '#e4bacc'),
     ('#e69caf', '#efb0c3', '#300f1a', '#f3b7cc', '230, 156, 175', ('#ebb0c1', '#e69caf', '#cb8098'), 'rgba(230, 156, 175, 0.05)')),
    ('terracotta', 'terracotta',
     ('#914d31', '#793b23', '#fffbf5', '#753c24', '145, 77, 49', ('#a05939', '#914d31', '#7a3f27'), 'rgba(145, 77, 49, 0.05)', '#f2e1d1', '#ddbca5'),
     ('#d99b76', '#e9b28f', '#291910', '#edbd9b', '217, 155, 118', ('#e1ae8c', '#d99b76', '#c38363'), 'rgba(217, 155, 118, 0.05)')),
    ('pine', 'pine',
     ('#246752', '#195340', '#f9fffb', '#17513f', '36, 103, 82', ('#307863', '#246752', '#174f3e'), 'rgba(36, 103, 82, 0.05)', '#daece2', '#b1d2c2'),
     ('#85c9a9', '#9cd8b9', '#0e231b', '#a6e0c3', '133, 201, 169', ('#9fd6b6', '#85c9a9', '#6bb38e'), 'rgba(133, 201, 169, 0.05)')),
    ('ink', 'ink',
     ('#355c87', '#24486e', '#f9fbff', '#244870', '53, 92, 135', ('#426c98', '#355c87', '#234469'), 'rgba(53, 92, 135, 0.05)', '#dee8f4', '#b4c8dd'),
     ('#91b6e4', '#a4c8ed', '#0e1c2d', '#b1d2f4', '145, 182, 228', ('#a9c9ea', '#91b6e4', '#789fcf'), 'rgba(145, 182, 228, 0.05)')),
    ('amber', 'amber',
     ('#8b5c13', '#754807', '#fffcf3', '#744a0e', '139, 92, 19', ('#996d23', '#8b5c13', '#714509'), 'rgba(139, 92, 19, 0.05)', '#f5e8c9', '#e4c98f'),
     ('#e7bc72', '#f2cc89', '#271b09', '#f1d193', '231, 188, 114', ('#eccd92', '#e7bc72', '#d4a552'), 'rgba(231, 188, 114, 0.05)')),
    ('shuimo', 'xuan',
     ('#252d2a', '#3b4742', '#fffefa', '#293f39', '37, 45, 42', ('#c24a3c', '#a9372b', '#7c241b'), 'rgba(169, 55, 43, 0.05)', '#e4e6df', '#c7cec6'),
     ('#e4e6dd', '#f3f2eb', '#181d1e', '#d6e3dd', '228, 230, 221', ('#d4604f', '#b8432f', '#86291e'), 'rgba(212, 96, 79, 0.05)')),
    ('graphite', 'graphite',
     ('#414e59', '#2f3a42', '#fcfdfe', '#34414d', '65, 78, 89', ('#53616c', '#414e59', '#313b45'), 'rgba(65, 78, 89, 0.05)', '#e2e8ec', '#bdcbd5'),
     ('#c1cdd4', '#d5dde2', '#192027', '#d3dfe4', '193, 205, 212', ('#d0dbe0', '#c1cdd4', '#a3b4bf'), 'rgba(193, 205, 212, 0.05)')),
]


def hex_to_rgb(h):
    h = h.lstrip('#')
    return tuple(int(h[i:i + 2], 16) for i in (0, 2, 4))


def rel_luma(h):
    def chan(c):
        c /= 255.0
        return c / 12.92 if c <= 0.03928 else ((c + 0.055) / 1.055) ** 2.4
    r, g, b = hex_to_rgb(h)
    return 0.2126 * chan(r) + 0.7152 * chan(g) + 0.0722 * chan(b)


def contrast(c1, c2):
    l1, l2 = rel_luma(c1), rel_luma(c2)
    return (max(l1, l2) + 0.05) / (min(l1, l2) + 0.05)


def light_vars(n, a):
    acc, hov, fg, ink, rgb, g, glow2, act, bact = a
    sh = n['shadow']
    return {
        '--bg-canvas': n['canvas'],
        '--bg-rail': n['rail'],
        '--bg-sidebar': n['rail'],
        '--bg-card': n['card'],
        '--bg-recessed': n['recessed'],
        '--bg-elevated': n['elevated'],
        '--bg-subtle': n['subtle'],
        '--bg-active': act,
        '--bg-hover': n['hover'],
        '--border-hairline': n['hairline'],
        '--border-control': n['control'],
        '--border-active': bact,
        '--border-strong': n['strong'],
        '--ink-primary': n['ink1'],
        '--ink-secondary': n['ink2'],
        '--ink-muted': n['ink3'],
        '--accent': acc,
        '--accent-hover': hov,
        '--accent-fg': fg,
        '--accent-ink': ink,
        '--accent-soft': f'rgba({rgb}, 0.09)',
        '--accent-ring': f'rgba({rgb}, 0.22)',
        '--switch-on': acc,
        '--switch-off': n['switch_off'],
        '--switch-thumb': '#ffffff',
        '--switch-thumb-off': '#ffffff',
        '--brand': acc,
        '--brand-fg': fg,
        '--brand-soft': f'rgba({rgb}, 0.11)',
        '--brand-gradient': f'linear-gradient(135deg, {g[0]} 0%, {g[1]} 55%, {g[2]} 100%)',
        '--brand-glow': f'rgba({rgb}, 0.09)',
        '--brand-glow-2': glow2,
        '--glass-bg': n['glass'],
        '--glass-border': 'rgba(255, 255, 255, 0.88)',
        '--glass-blur': 'blur(20px) saturate(1.4)',
        '--deck-highlight': 'rgba(255, 255, 255, 0.92)',
        '--scrollbar-thumb': f'rgba({sh}, 0.18)',
        '--scrollbar-thumb-hover': f'rgba({sh}, 0.34)',
        '--elev-xs': f'0 1px 2px rgba({sh}, 0.04)',
        '--elev-sm': f'0 1px 2px rgba({sh}, 0.04), 0 4px 12px -4px rgba({sh}, 0.06)',
        '--elev-md': f'0 2px 6px -2px rgba({sh}, 0.06), 0 12px 28px -10px rgba({sh}, 0.11)',
        '--elev-lg': f'0 6px 16px -4px rgba({sh}, 0.08), 0 22px 48px -14px rgba({sh}, 0.16)',
        '--elev-xl': f'0 12px 28px -6px rgba({sh}, 0.10), 0 36px 84px -18px rgba({sh}, 0.22)',
    }


def dark_vars(n, a):
    acc, hov, fg, ink, rgb, g, glow2 = a
    ln = n['line']
    return {
        '--bg-canvas': n['canvas'],
        '--bg-rail': n['rail'],
        '--bg-sidebar': n['rail'],
        '--bg-card': n['card'],
        '--bg-recessed': n['recessed'],
        '--bg-elevated': n['elevated'],
        '--bg-subtle': n['subtle'],
        '--bg-active': f'rgba({rgb}, 0.14)',
        '--bg-hover': n['hover'],
        '--border-hairline': f'rgba({ln}, 0.08)',
        '--border-control': f'rgba({ln}, 0.13)',
        '--border-active': f'rgba({rgb}, 0.34)',
        '--border-strong': f'rgba({ln}, 0.22)',
        '--ink-primary': n['ink1'],
        '--ink-secondary': n['ink2'],
        '--ink-muted': n['ink3'],
        '--accent': acc,
        '--accent-hover': hov,
        '--accent-fg': fg,
        '--accent-ink': ink,
        '--accent-soft': f'rgba({rgb}, 0.14)',
        '--accent-ring': f'rgba({rgb}, 0.32)',
        '--switch-on': acc,
        '--switch-off': n['switch_off'],
        '--switch-thumb': n.get('thumb_on', fg),
        '--switch-thumb-off': n['thumb_off'],
        '--brand': acc,
        '--brand-fg': n.get('brand_fg', fg),
        '--brand-soft': f'rgba({rgb}, 0.15)',
        '--brand-gradient': f'linear-gradient(135deg, {g[0]} 0%, {g[1]} 55%, {g[2]} 100%)',
        '--brand-glow': f'rgba({rgb}, 0.12)',
        '--brand-glow-2': glow2,
        '--glass-bg': n['glass'],
        '--glass-border': f'rgba({ln}, 0.12)',
        '--glass-blur': 'blur(20px) saturate(1.35)',
        '--deck-highlight': f'rgba({ln}, 0.06)',
        '--scrollbar-thumb': f'rgba({ln}, 0.18)',
        '--scrollbar-thumb-hover': f'rgba({ln}, 0.34)',
        '--elev-xs': '0 1px 2px rgba(2, 6, 12, 0.38)',
        '--elev-sm': '0 1px 2px rgba(2, 6, 12, 0.34), 0 6px 16px -4px rgba(2, 6, 12, 0.44)',
        '--elev-md': '0 3px 10px -2px rgba(2, 6, 12, 0.44), 0 14px 32px -10px rgba(2, 6, 12, 0.56)',
        '--elev-lg': '0 8px 18px -4px rgba(2, 6, 12, 0.52), 0 26px 56px -14px rgba(2, 6, 12, 0.66)',
        '--elev-xl': '0 12px 28px -5px rgba(2, 6, 12, 0.58), 0 42px 90px -18px rgba(2, 6, 12, 0.74)',
    }


def block(selector, vs, extra=''):
    body = '\n'.join(f'  {k}: {v};' for k, v in vs.items())
    return f'{selector} {{\n{body}\n{extra}}}\n'


def audit_wcag():
    failures = []
    total_checks = 0
    min_by_label = {}
    for name, neu, la, da in SKINS:
        for mode, n, a in (('light', NEUTRALS[neu]['L'], la), ('dark', NEUTRALS[neu]['D'], da)):
            acc, _, fg, ink = a[0], a[1], a[2], a[3]
            checks = [
                ('ink1/canvas', n['ink1'], n['canvas'], 7.0),
                ('ink1/card', n['ink1'], n['card'], 7.0),
                ('ink2/canvas', n['ink2'], n['canvas'], 4.5),
                ('ink3/canvas', n['ink3'], n['canvas'], 4.5),
                ('ink3/rail', n['ink3'], n['rail'], 4.5),
                ('ink/canvas', ink, n['canvas'], 4.5),
                ('fg/accent', fg, acc, 4.5),
            ]
            if mode == 'light':
                act = a[7]
                checks.append(('ink3/active', n['ink3'], act, 4.5))
                checks.append(('ink/active', ink, act, 4.5))
            for label, c1, c2, min_ratio in checks:
                total_checks += 1
                r = contrast(c1, c2)
                prev = min_by_label.get(label)
                if prev is None or r < prev[0]:
                    min_by_label[label] = (r, f'{name}.{mode}', min_ratio)
                if r < min_ratio:
                    failures.append(f'{name}.{mode}.{label}: {r:.2f} < {min_ratio}')
    if failures:
        raise SystemExit('WCAG contrast audit failed:\n  ' + '\n  '.join(failures))
    return total_checks, min_by_label


def main():
    total_checks, min_by_label = audit_wcag()
    by = {s[0]: s for s in SKINS}
    _, neu, la, da = by['harbor']
    tokens_path = os.path.join(SRC, 'tokens.css')
    t = open(tokens_path).read()
    ls = t.index('/* ─── Light Theme')
    le = t.index('  /* Fixed Workbench Chrome Geometry')
    head = '/* ─── Light Theme · default skin "harbor" (generated by scripts/gen-skins.py) ─ */\n:root {\n'
    lv = '\n'.join(f'  {k}: {v};' for k, v in light_vars(NEUTRALS[neu]['L'], la).items())
    t = t[:ls] + head + lv + '\n\n' + t[le:]
    ds = t.index('/* ─── Dark Theme')
    de = t.index('/* Prevent transition flash')
    dv = block(
        '/* ─── Dark Theme · default skin "harbor" (generated) ─────────────────────── */\n.dark',
        dark_vars(NEUTRALS[neu]['D'], da),
        '  color-scheme: dark;\n',
    )
    t = t[:ds] + dv + '\n' + t[de:]
    open(tokens_path, 'w').write(t)

    out = [
        '/* ==========================================================================\n'
        '   TBoat Ink Wash Skins — generated by scripts/gen-skins.py\n'
        '   Activate with <html data-skin="coral"> (default "harbor" lives in tokens.css).\n'
        '   Every skin passes automated WCAG AA (>= 4.5:1; primary >= 7.0:1) in light & dark.\n'
        '   ========================================================================== */\n'
    ]
    for name, neu, la, da in SKINS:
        out.append(f'/* ── {name} ── */')
        root = f":root[data-skin='{name}']"
        preview = f"[data-preview='{name}']"
        landscape = 'river' if name == 'shuimo' else name
        out.append(block(f"{root}, {preview}", {
            '--ink-landscape': f"url('../assets/ink/{landscape}.webp')",
            '--preview-paper': NEUTRALS[neu]['L']['canvas'],
            '--preview-pigment': '#a9372b' if name == 'shuimo' else la[0],
        }))
        out.append(block(f"{root}.dark, {preview}[data-night='true']", {
            '--preview-paper': NEUTRALS[neu]['D']['canvas'],
            '--preview-pigment': '#ed8574' if name == 'shuimo' else da[0],
        }))
        if name == 'harbor':
            continue
        out.append(block(root, light_vars(NEUTRALS[neu]['L'], la)))
        out.append(block(f"{root}.dark", dark_vars(NEUTRALS[neu]['D'], da)))
    open(os.path.join(SRC, 'skins.css'), 'w').write('\n'.join(out))
    print(f'generated {len(SKINS)} skins ({total_checks}/{total_checks} WCAG AA checks passed)')
    for label, (r, who, req) in min_by_label.items():
        print(f'  min {label:12s}: {r:5.2f}:1 (>= {req:.1f}:1) [{who}]')


if __name__ == '__main__':
    main()
