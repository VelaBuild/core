<?php

namespace VelaBuild\Core\Support;

/**
 * Heading levels of an article's text, in order.
 *
 * Writers pick a level for its size, so many articles open with a third-level heading right under
 * the page's title. Outlines and screen readers then find a level missing.
 */
final class HeadingLevels
{
    /**
     * Adds `data.tag_level` to every header block: its own level, or one below the heading before
     * it when that would skip a level, and always below the heading the text stands under.
     * `data.level` still says how big the writer wanted it.
     *
     * @param  array<int, mixed>  $blocks  editor blocks
     * @param  int  $under  level of the heading the text stands under
     * @return array<int, mixed>
     */
    public static function fit(array $blocks, int $under = 1): array
    {
        $before = $under;
        foreach ($blocks as $i => $block) {
            if (! is_array($block) || ($block['type'] ?? null) !== 'header') {
                continue;
            }
            $level = max($under + 1, min(6, (int) ($block['data']['level'] ?? 2)));
            $before = min($level, $before + 1);
            $blocks[$i]['data']['tag_level'] = $before;
        }

        return $blocks;
    }
}
