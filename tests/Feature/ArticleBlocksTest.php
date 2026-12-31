<?php

namespace VelaBuild\Core\Tests\Feature;

use Illuminate\Foundation\Testing\DatabaseTransactions;
use PHPUnit\Framework\Attributes\DataProvider;
use VelaBuild\Core\Models\Content;
use VelaBuild\Core\Tests\PackageTestCase;

/** Every article view shows every kind of block: one without tables left the price tables of seven articles out. */
class ArticleBlocksTest extends PackageTestCase
{
    use DatabaseTransactions;

    /** @return array<string, array{string}> */
    public static function views(): array
    {
        $views = ['fallback' => ['vela::public.posts.show']];
        foreach (glob(dirname(__DIR__, 2) . '/resources/views/templates/*/article.blade.php') as $file) {
            $name = basename(dirname($file));
            $views[$name] = ["vela::templates.$name.article"];
        }

        return $views;
    }

    #[DataProvider('views')]
    public function test_nothing_in_an_article_is_left_out(string $view): void
    {
        $post = Content::create(['title' => 'Charter prices', 'slug' => 'charter-prices', 'type' => 'post', 'status' => 'published', 'description' => 'What a coach costs.', 'published_at' => '2026-12-01 08:00:00',
            'content' => json_encode(['blocks' => [
                ['type' => 'paragraph', 'data' => ['text' => 'First words']],
                ['type' => 'header', 'data' => ['text' => 'Rates', 'level' => 2]],
                ['type' => 'list', 'data' => ['style' => 'ordered', 'items' => ['Step one', ['content' => 'Step two', 'items' => []]]]],
                ['type' => 'table', 'data' => ['withHeadings' => true, 'content' => [['Vehicle', 'Hourly rate'], ['<strong>Minibus</strong>', '$130 / hr']]]],
                ['type' => 'quote', 'data' => ['text' => 'Said by a driver', 'caption' => 'Ann']],
                ['type' => 'code', 'data' => ['code' => 'if (a < b)']],
                ['type' => 'delimiter', 'data' => []],
                ['type' => 'callout', 'data' => ['text' => 'A kind nobody knows yet']],
            ]])]);

        $html = view($view, ['post' => $post, 'relatedPosts' => collect(), 'metaTags' => \VelaBuild\Core\Helpers\MetaTagsHelper::forContent($post)])->render();

        foreach (['First words', 'Rates', 'Step one', 'Step two', 'Hourly rate', '$130 / hr', 'Said by a driver', 'Ann', 'if (a &lt; b)', 'A kind nobody knows yet'] as $words) {
            $this->assertStringContainsString($words, $html, $words);
        }
        $this->assertMatchesRegularExpression('~<ol\b[^>]*>\s*<li[^>]*>Step one</li>~', $html);
        $this->assertMatchesRegularExpression('~<table\b.*<th\b[^>]*>Vehicle</th>.*<td\b[^>]*><strong>Minibus</strong></td>~s', $html);
        $this->assertStringContainsString('<hr', $html);
    }
}
