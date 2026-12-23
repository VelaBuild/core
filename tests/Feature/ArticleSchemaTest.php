<?php

namespace VelaBuild\Core\Tests\Feature;

use Illuminate\Foundation\Testing\DatabaseTransactions;
use VelaBuild\Core\Models\Content;
use VelaBuild\Core\Services\StaticSiteGenerator;
use VelaBuild\Core\Tests\PackageTestCase;

/**
 * An article says in structured data what it is, who published it and when, and
 * names its own address, also in the file written while another page is open.
 */
class ArticleSchemaTest extends PackageTestCase
{
    use DatabaseTransactions;

    private string $staticDir;

    protected function setUp(): void
    {
        parent::setUp();
        $this->staticDir = sys_get_temp_dir() . '/vela-article-schema-' . bin2hex(random_bytes(4));
        mkdir($this->staticDir);
        config(['vela.static.path' => $this->staticDir, 'app.url' => 'https://example.test']);
    }

    protected function tearDown(): void
    {
        (new \Illuminate\Filesystem\Filesystem())->deleteDirectory($this->staticDir);
        parent::tearDown();
    }

    private function article(): Content
    {
        return Content::create([
            'title' => 'Care for </script> Adire', 'slug' => 'care-for-adire', 'type' => 'post', 'status' => 'published',
            'description' => 'Wash it in cold water & dry it in the shade.', 'content' => '<p>Text</p>', 'published_at' => '2026-12-01 08:00:00',
        ]);
    }

    /** @return array<string, mixed> */
    private function schema(string $html): array
    {
        $this->assertSame(1, preg_match_all('#<script type="application/ld\+json">(.+?)</script>#s', $html, $found));

        return json_decode($found[1][0], true, 16, JSON_THROW_ON_ERROR);
    }

    public function test_an_article_page_describes_itself(): void
    {
        $this->article();
        $schema = $this->schema((string) $this->get('/posts/care-for-adire')->assertOk()->getContent());

        $this->assertSame('BlogPosting', $schema['@type']);
        $this->assertSame('Care for </script> Adire', $schema['headline']);
        $this->assertSame('Wash it in cold water & dry it in the shade.', $schema['description']);
        $this->assertStringStartsWith('2026-12-01T08:00:00', $schema['datePublished']);
        $this->assertStringEndsWith('/posts/care-for-adire', $schema['mainEntityOfPage']);
        $this->assertSame('Organization', $schema['publisher']['@type']);
        $this->assertArrayNotHasKey('image', $schema);
    }

    public function test_the_stored_file_names_the_article_and_not_the_page_that_was_open(): void
    {
        $article = $this->article();
        app(StaticSiteGenerator::class)->generateContent($article);
        $html = (string) file_get_contents($this->staticDir . '/posts/care-for-adire/index.html');

        $this->assertStringContainsString('<meta property="og:url" content="https://example.test/posts/care-for-adire">', $html);
        $this->assertSame('https://example.test/posts/care-for-adire', $this->schema($html)['mainEntityOfPage']);
    }

    public function test_other_pages_carry_no_article(): void
    {
        $this->article();
        $this->assertStringNotContainsString('BlogPosting', (string) $this->get('/posts')->assertOk()->getContent());
    }
}
