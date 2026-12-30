<?php

namespace VelaBuild\Core\Mcp;

use VelaBuild\Core\Models\Page;

/**
 * New words for a page made of rows of blocks, sent by a connected client.
 *
 * A client reads a page body as its rows and blocks and sends the same back with other text in it.
 * Only the text of existing blocks may differ: rows, blocks, layout, settings, addresses, forms and
 * code stay as the page builder left them, and markup keeps its balance, so an approved text change
 * can neither break the design nor add something that runs in a visitor's browser.
 */
final class PageBody
{
    /** Entries that a list in a block (questions, cards, paragraphs) may gain in one change. */
    private const MORE = 12;

    /** Content fields that say what something is or where it leads, not what a visitor reads. */
    private const FIXED = '~(?:^|_)(?:type|url|href|src|link|image|images|icon|video|class|style|target|action|method|code|language|media|media_id|embed)$~i';

    /** Markup that runs, loads, or collects something: it has to stay exactly as it is. */
    private const LIVE = '~<\s*/?\s*(?:script|iframe|object|embed|form|input|button|textarea|select|option|style|link|meta|base|svg|img|picture|source|video|audio|template|noscript)\b[^>]*>|\son[a-z]+\s*=\s*(?:"[^"]*"|\'[^\']*\'|[^\s>]+)|\b(?:javascript|vbscript|data)\s*:~i';

    private const PAIRED = ['div', 'section', 'article', 'aside', 'header', 'footer', 'main', 'nav', 'figure', 'ul', 'ol', 'li', 'dl', 'table', 'thead', 'tbody', 'tr', 'td', 'th', 'a', 'span', 'p', 'em', 'strong', 'b', 'i', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'details', 'summary', 'blockquote', 'pre'];

    /**
     * @param  list<array{row: array<string, mixed>, blocks: list<array<string, mixed>>}>  $rows  the page as it is
     * @return array<int, string>|null the new content of each changed block by its id, or null when more than text differs
     */
    public static function changes(array $rows, mixed $body): ?array
    {
        $new = is_string($body) ? json_decode($body, true) : null;
        // As a client gets it: through JSON.
        $old = json_decode((string) json_encode($rows), true);
        if (! is_array($new) || ! array_is_list($new) || count($new) !== count($old)) {
            return null;
        }
        $changes = [];
        foreach ($old as $at => $row) {
            $sent = $new[$at];
            if (! is_array($sent) || ! is_array($sent['blocks'] ?? null) || count($sent) !== 2 || count($sent['blocks']) !== count($row['blocks'])
                || self::frame($sent['row'] ?? null) !== self::frame($row['row'])) {
                return null;
            }
            foreach ($row['blocks'] as $place => $block) {
                $other = $sent['blocks'][$place] ?? null;
                if (self::frame($other) !== self::frame($block)) {
                    return null;
                }
                if ($other['content'] === $block['content']) {
                    continue;
                }
                $was = json_decode((string) $block['content'], true);
                $is = is_string($other['content']) ? json_decode($other['content'], true) : null;
                if (! is_array($was) || ! is_array($is) || ! self::alike($was, $is)) {
                    return null;
                }
                $changes[(int) $block['id']] = $other['content'];
            }
        }

        return $changes;
    }

    /** @param  array<int, string>  $contents  block content as stored, by block id */
    public static function write(Page $page, array $contents): void
    {
        foreach ($page->rows()->with('blocks')->get() as $row) {
            foreach ($row->blocks as $block) {
                if (isset($contents[$block->id]) && $contents[$block->id] !== $block->getAttributes()['content']) {
                    // As it was written: decoding and encoding would turn an empty object into a list.
                    $block->setRawAttributes(['content' => $contents[$block->id]] + $block->getAttributes())->save();
                }
            }
        }
        // The page counts as changed, so its saved copy, the sitemap and the caches follow.
        $page->touch();
    }

    /**
     * The block contents a snapshot holds, by block id.
     *
     * @param  array<mixed>  $rows
     * @return array<int, string>
     */
    public static function contents(array $rows): array
    {
        $contents = [];
        foreach ($rows as $row) {
            foreach ($row['blocks'] ?? [] as $block) {
                if (is_string($block['content'] ?? null)) {
                    $contents[(int) $block['id']] = $block['content'];
                }
            }
        }

        return $contents;
    }

    /** A page body without the times its parts were saved, which an undo moves although the words are back. */
    public static function withoutTimes(mixed $body): mixed
    {
        $rows = is_string($body) ? json_decode($body, true) : null;
        if (! is_array($rows)) {
            return $body;
        }
        foreach ($rows as &$row) {
            if (! is_array($row)) {
                return $body;
            }
            unset($row['row']['created_at'], $row['row']['updated_at']);
            foreach ($row['blocks'] ?? [] as $at => $_) {
                unset($row['blocks'][$at]['created_at'], $row['blocks'][$at]['updated_at']);
            }
        }

        return $rows;
    }

    /** Everything about a row or block except its text and the times it was saved. */
    private static function frame(mixed $part): ?array
    {
        if (! is_array($part)) {
            return null;
        }
        unset($part['content'], $part['created_at'], $part['updated_at']);
        ksort($part);

        return $part;
    }

    private static function alike(mixed $was, mixed $is, string $field = ''): bool
    {
        if (is_string($was) && is_string($is)) {
            return $was === $is || (preg_match(self::FIXED, $field) !== 1 && self::sameMarkup($was, $is));
        }
        if (! is_array($was) || ! is_array($is)) {
            return $was === $is;
        }
        if ($was === $is) {
            return true;
        }
        if (preg_match(self::FIXED, $field) === 1) {
            return false;
        }
        if (array_is_list($was) && array_is_list($is) && $was !== []) {
            // An entry may be reworded, added or taken out, but each has to be built like one that is there.
            return $is !== [] && count($is) <= count($was) + self::MORE && array_reduce($is, static fn (bool $fine, mixed $entry): bool => $fine
                && array_filter($was, static fn (mixed $model): bool => self::alike($model, $entry, $field)) !== [], true);
        }
        if (array_keys($was) != array_keys($is) && (array_diff_key($was, $is) !== [] || array_diff_key($is, $was) !== [])) {
            return false;
        }
        foreach ($was as $key => $value) {
            // An editor's own mark on a paragraph; a new paragraph has a new one.
            if ($key === 'id' && isset($was['type'], $was['data']) && is_string($is[$key]) && preg_match('/^[\w-]{1,40}$/D', $is[$key]) === 1) {
                continue;
            }
            if (! self::alike($value, $is[$key], (string) $key)) {
                return false;
            }
        }

        return true;
    }

    private static function sameMarkup(string $was, string $is): bool
    {
        if (self::live($was) !== self::live($is)) {
            return false;
        }
        foreach (self::PAIRED as $tag) {
            if (self::open($was, $tag) !== self::open($is, $tag)) {
                return false;
            }
        }

        return true;
    }

    /** @return list<string> */
    private static function live(string $html): array
    {
        preg_match_all(self::LIVE, html_entity_decode($html, ENT_QUOTES | ENT_HTML5, 'UTF-8'), $found);
        sort($found[0]);

        return $found[0];
    }

    /** How many of a tag are left open. */
    private static function open(string $html, string $tag): int
    {
        return preg_match_all('~<'.$tag.'(?=[\s>/])[^>]*>~i', $html) - preg_match_all('~</'.$tag.'\s*>~i', $html);
    }
}
