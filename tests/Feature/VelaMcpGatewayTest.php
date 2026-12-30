<?php

namespace VelaBuild\Core\Tests\Feature;

use Symfony\Component\HttpKernel\Exception\HttpException;
use VelaBuild\Core\Mcp\VelaMcpGateway;
use VelaBuild\Core\Mcp\VelaServer;
use VelaBuild\Core\Mcp\VelaTool;
use VelaBuild\Core\Models\Category;
use VelaBuild\Core\Models\Content;
use VelaBuild\Core\Models\Menu;
use VelaBuild\Core\Models\VelaConfig;
use VelaBuild\Core\Tests\PackageTestCase;

class VelaMcpGatewayTest extends PackageTestCase
{
    public function test_official_mcp_server_exposes_structured_tools(): void
    {
        VelaServer::tool(new VelaTool('site.describe'))
            ->assertOk()
            ->assertStructuredContent(fn ($json) => $json->where('platform', 'vela')->etc());
    }

    public function test_site_and_content_bodies_use_a_body_format_clients_recognise(): void
    {
        // Page rows and article Editor.js documents are both structured blocks, read back as
        // such. Clients such as Gemma accept only html, markdown, mdx or blocks and refuse the
        // whole connection on anything else; they write articles in Markdown, converted here.
        $gateway = app(VelaMcpGateway::class);
        $article = Content::create(['title' => 'Blocks', 'slug' => 'blocks', 'content' => '{"blocks":[]}', 'status' => 'published']);
        $describe = $gateway->call('site.describe', []);
        $create = collect($describe['capabilities'])->firstWhere('key', 'content.create');

        $this->assertSame('markdown', $describe['preferred_body_format']);
        $this->assertSame('/posts/', $create['constraints']['create_path_prefix']);
        $this->assertSame('blocks', $gateway->call('content.get', ['external_id' => 'article:'.$article->id])['data']['body_format']);
    }

    public function test_a_markdown_article_is_previewed_at_its_address_then_published_and_reverted(): void
    {
        $gateway = app(VelaMcpGateway::class);
        $payload = ['title' => 'Day trips', 'body' => "Intro line.\n\n## The route\n\nRide **south** along the coast.", 'description' => 'Where to ride.'];
        $args = ['capability' => 'content.create', 'target_url' => 'http://localhost/posts/day-trips', 'payload' => $payload, 'rationale' => 'Publish the approved article', 'idempotency_key' => 'gemma-create-1'];

        $prepared = $gateway->call('propose', $args);

        // The operation is the one a client previews itself: a creation at the address.
        $this->assertSame([['op' => 'create', 'target' => '/posts/day-trips', 'field' => null, 'before' => null, 'after' => ['path' => '/posts/day-trips'] + $payload,
            'note' => 'A new page at this path; reverting this proposal removes it.']], $prepared['diff']['operations']);
        $this->assertSame($prepared, $gateway->call('propose', $args));
        $this->assertFalse(Content::where('slug', 'day-trips')->exists());

        $applied = $gateway->call('apply', ['proposal_id' => 'approved', 'external_ref' => $prepared['external_ref']]);
        $article = Content::where('slug', 'day-trips')->firstOrFail();
        $blocks = json_decode($article->content, true)['blocks'];
        $this->assertSame(url('/posts/day-trips'), $applied['resulting_url']);
        $this->assertSame('published', $article->status);
        $this->assertSame('Where to ride.', $article->description);
        $this->assertSame('header', collect($blocks)->firstWhere('data.text', 'The route')['type']);
        $this->assertStringContainsString('<strong>south</strong>', json_encode($blocks, JSON_UNESCAPED_SLASHES));
        $this->assertSame('article:'.$article->id, $gateway->call('content.get', ['path' => '/posts/day-trips'])['data']['external_id']);
        $this->get('/posts/day-trips')->assertOk();

        $gateway->call('revert', ['proposal_id' => 'approved', 'external_ref' => $prepared['external_ref']]);
        $this->assertSoftDeleted($article);
    }

    public function test_a_new_article_needs_a_free_posts_address(): void
    {
        $gateway = app(VelaMcpGateway::class);
        Content::create(['title' => 'Taken', 'slug' => 'taken', 'content' => '{"blocks":[]}', 'status' => 'published']);
        $propose = fn (string $url, string $key) => $gateway->call('propose', ['capability' => 'content.create', 'target_url' => $url,
            'payload' => ['title' => 'New', 'body' => 'Text'], 'rationale' => 'Publish', 'idempotency_key' => $key]);

        foreach ([['http://localhost/posts/taken', 409], ['http://localhost/blog/new', 422], ['https://elsewhere.test/posts/new', 422]] as [$url, $status]) {
            try {
                $propose($url, $url);
                $this->fail('Expected a refusal for '.$url);
            } catch (HttpException $e) {
                $this->assertSame($status, $e->getStatusCode(), $url);
            }
        }
    }

    public function test_structured_data_is_added_to_a_page_shown_in_its_head_and_undone(): void
    {
        $gateway = app(VelaMcpGateway::class);
        $page = \VelaBuild\Core\Models\Page::create(['title' => 'Find us', 'slug' => 'find-us', 'status' => 'published', 'locale' => 'en']);
        $id = 'page:'.$page->id;
        $business = ['@type' => 'LocalBusiness', 'name' => 'Stove </script> Shop', 'address' => ['@type' => 'PostalAddress', 'streetAddress' => '12 High Street']];
        $propose = fn (array $payload, string $key, string $target) => $gateway->call('propose', ['capability' => 'schema.update', 'target_external_id' => $target,
            'payload' => $payload, 'rationale' => 'Say where the business is', 'idempotency_key' => $key]);
        $this->assertContains('schema.update', array_column($gateway->call('site.describe', [])['capabilities'], 'key'));

        $before = $gateway->call('content.get', ['external_id' => $id])['data'];
        $prepared = $propose(['schema' => [$business]], 'schema-1', $id);
        $this->assertSame([['op' => 'update', 'target' => $id, 'field' => 'meta.schema', 'before' => [], 'after' => [$business], 'note' => null]], $prepared['diff']['operations']);

        $gateway->call('apply', ['proposal_id' => 'approved', 'external_ref' => $prepared['external_ref']]);
        $this->assertSame([$business], $gateway->call('content.get', ['external_id' => $id])['data']['meta']['schema']);
        $html = (string) $this->get('/find-us')->assertOk()->getContent();
        $this->assertSame(1, preg_match_all('#<script type="application/ld\+json">(.+?)</script>#s', $html, $found));
        $this->assertEquals(['@context' => 'https://schema.org', '@graph' => [$business]], json_decode($found[1][0], true));

        $gateway->call('revert', ['proposal_id' => 'approved', 'external_ref' => $prepared['external_ref']]);
        $this->assertNull($page->fresh()->structured_data);
        $this->assertSame($before['content_hash'], $gateway->call('content.get', ['external_id' => $id])['data']['content_hash']);

        $article = Content::create(['title' => 'Post', 'slug' => 'schema-post', 'content' => '{"blocks":[]}', 'status' => 'published']);
        foreach ([[['schema' => [$business]], 'article:'.$article->id], [['schema' => []], $id], [['schema' => [['name' => 'No type']]], $id], [['schema' => [$business], 'title' => 'X'], $id]] as $i => [$payload, $target]) {
            try {
                $propose($payload, 'schema-refused-'.$i, $target);
                $this->fail('Expected 422 for case '.$i);
            } catch (HttpException $e) {
                $this->assertSame(422, $e->getStatusCode());
            }
        }
    }

    public function test_an_unknown_address_is_answered_as_not_found_over_mcp(): void
    {
        // A client only treats an address as free for a new article on a real "not found".
        // (laravel/mcp hands tools their arguments from its own provider, which a site
        // auto-discovers but the package tests do not.)
        $this->app->register(\Laravel\Mcp\Server\McpServiceProvider::class);
        app(\VelaBuild\Core\Services\McpSettingsService::class)->set('enabled', '1');
        app(\VelaBuild\Core\Services\McpSettingsService::class)->set('api_key', 'test-key');
        $call = fn (array $arguments) => $this->withToken('test-key')->postJson('/api/mcp', ['jsonrpc' => '2.0', 'id' => '1', 'method' => 'tools/call',
            'params' => ['name' => 'content.get', 'arguments' => $arguments, '_meta' => ['io.modelcontextprotocol/protocolVersion' => '2026-07-28', 'io.modelcontextprotocol/clientCapabilities' => new \stdClass]]],
            ['MCP-Protocol-Version' => '2026-07-28', 'Mcp-Method' => 'tools/call', 'Mcp-Name' => 'content.get']);

        $article = Content::create(['title' => 'Here', 'slug' => 'here', 'content' => '{"blocks":[]}', 'status' => 'published']);
        $call(['path' => '/posts/here'])->assertOk()->assertJsonPath('result.structuredContent.data.external_id', 'article:'.$article->id);
        $call(['path' => '/posts/nothing-here'])->assertNotFound()->assertJsonPath('ok', false)->assertJsonPath('error.code', 'not_found');
        $call(['external_id' => 'article:999999'])->assertNotFound()->assertJsonPath('error.code', 'not_found');
    }

    public function test_meta_and_body_edits_are_previewed_per_field_and_write_the_right_columns(): void
    {
        $gateway = app(VelaMcpGateway::class);
        $page = \VelaBuild\Core\Models\Page::create(['title' => 'About', 'slug' => 'about', 'status' => 'published', 'locale' => 'en', 'meta_description' => 'Old']);
        $meta = $gateway->call('propose', ['capability' => 'meta.update', 'target_external_id' => 'page:'.$page->id,
            'payload' => ['title' => 'About the café', 'description' => 'New'], 'rationale' => 'Better snippet', 'idempotency_key' => 'meta-1']);

        $this->assertSame([['op' => 'create', 'target' => 'page:'.$page->id, 'field' => 'meta.title', 'before' => null, 'after' => 'About the café', 'note' => null],
            ['op' => 'update', 'target' => 'page:'.$page->id, 'field' => 'meta.description', 'before' => 'Old', 'after' => 'New', 'note' => null]], $meta['diff']['operations']);
        $gateway->call('apply', ['proposal_id' => 'approved', 'external_ref' => $meta['external_ref']]);
        $page->refresh();
        $this->assertSame(['About', 'About the café', 'New'], [$page->title, $page->meta_title, $page->meta_description]);

        $article = Content::create(['title' => 'Post', 'slug' => 'post', 'content' => '{"blocks":[]}', 'description' => 'Short', 'status' => 'published']);
        $body = $gateway->call('propose', ['capability' => 'content.update', 'target_external_id' => 'article:'.$article->id,
            'payload' => ['body' => 'Fresh **text**.'], 'rationale' => 'Refresh', 'idempotency_key' => 'body-1']);
        $this->assertSame([['op' => 'update', 'target' => 'article:'.$article->id, 'field' => 'body', 'before' => '{"blocks":[]}', 'after' => 'Fresh **text**.', 'note' => null]], $body['diff']['operations']);
        $gateway->call('apply', ['proposal_id' => 'approved', 'external_ref' => $body['external_ref']]);
        $this->assertStringContainsString('<strong>text</strong>', json_encode(json_decode($article->fresh()->content, true), JSON_UNESCAPED_SLASHES));

        // An article has no SEO title of its own, and a page body is its rows of blocks.
        foreach ([['meta.update', 'article:'.$article->id, ['title' => 'X']], ['content.update', 'page:'.$page->id, ['body' => 'X']]] as $i => [$capability, $target, $payload]) {
            try {
                $gateway->call('propose', ['capability' => $capability, 'target_external_id' => $target, 'payload' => $payload, 'rationale' => 'r', 'idempotency_key' => 'refused-'.$i]);
                $this->fail('Expected 422 for '.$capability);
            } catch (HttpException $e) {
                $this->assertSame(422, $e->getStatusCode());
            }
        }
    }

    public function test_the_words_of_a_page_are_changed_and_put_back_and_its_design_is_left_alone(): void
    {
        $gateway = app(VelaMcpGateway::class);
        $page = \VelaBuild\Core\Models\Page::create(['title' => 'Hosting', 'slug' => 'hosting', 'status' => 'published', 'locale' => 'en']);
        $row = \VelaBuild\Core\Models\PageRow::create(['page_id' => $page->id, 'name' => 'Hero', 'width' => 'contained', 'order_column' => 0]);
        $block = fn (string $type, array $content, int $order) => \VelaBuild\Core\Models\PageBlock::create(['page_row_id' => $row->id, 'column_index' => 0, 'column_width' => 12, 'order_column' => $order, 'type' => $type, 'content' => $content, 'settings' => []]);
        // Stored text is escaped twice in a body: once in the block, once in the body around it.
        $html = $block('html', ['html' => '<section class="hero"><h1>Fast hosting</h1><p>We host it.</p><form action="/join"><input name="mail"></form></section>'], 0);
        $cta = $block('cta', ['heading' => 'Start', 'primary_button_url' => '/join'], 1);
        $faq = $block('accordion', ['items' => [['title' => 'Is it fast?', 'content' => 'Yes.']]], 2);
        $constraint = collect($gateway->call('site.describe', [])['capabilities'])->firstWhere('key', 'content.update')['constraints'];
        $this->assertSame(['page_text' => true], $constraint);

        $body = fn (): string => $gateway->call('content.get', ['external_id' => 'page:'.$page->id])['data']['body'];
        $in = fn (string $from, string $to): string => str_replace(substr(json_encode(substr(json_encode($from), 1, -1)), 1, -1), substr(json_encode(substr(json_encode($to), 1, -1)), 1, -1), $body());
        $propose = fn (string $new, string $key) => $gateway->call('propose', ['capability' => 'content.update', 'target_external_id' => 'page:'.$page->id, 'payload' => ['body' => $new], 'rationale' => 'Answer the question', 'idempotency_key' => $key]);
        $refused = [
            'script' => $in('We host it.', 'We host it.<script>alert(1)</script>'),
            'handler' => $in('We host it.', '<b onclick="x()">We host it.</b>'),
            'form lost' => $in('<form action="/join"><input name="mail"></form>', ''),
            'form sent elsewhere' => $in('action="/join"', 'action="https://elsewhere.test"'),
            'unclosed' => $in('We host it.', '<div>We host it.'),
            'address' => str_replace('_button_url\\":\\"\\\\\\/join', '_button_url\\":\\"\\\\\\/away', $body()),
            'field' => str_replace('\\"heading\\":', '\\"extra\\":\\"x\\",\\"heading\\":', $body()),
            'type' => str_replace('"type":"cta"', '"type":"html"', $body()),
            'width' => str_replace('contained', 'full', $body()),
            'block gone' => json_encode([['row' => json_decode($body(), true)[0]['row'], 'blocks' => array_slice(json_decode($body(), true)[0]['blocks'], 0, 2)]]),
            'nothing' => $body(),
            'markdown' => 'New text',
        ];
        foreach ($refused as $why => $new) {
            $why === 'nothing' || $this->assertNotSame($body(), $new, $why);
            try {
                $propose($new, 'refused-'.$why);
                $this->fail('Expected 422 for '.$why);
            } catch (HttpException $e) {
                $this->assertSame(422, $e->getStatusCode(), $why);
            }
        }

        $new = $in('We host it.', 'Managed hosting costs <strong>€9</strong> a month.');
        $new = str_replace(substr(json_encode('{"title":"Is it fast?","content":"Yes."}'), 1, -1), substr(json_encode('{"title":"Is it fast?","content":"Yes."},{"title":"What does it cost?","content":"From 9 euro."}'), 1, -1), $new);
        $prepared = $propose($new, 'words-1');
        $this->assertSame(['body', $body(), $new], [$prepared['diff']['operations'][0]['field'], $prepared['diff']['operations'][0]['before'], $prepared['diff']['operations'][0]['after']]);
        $this->assertStringNotContainsString('€9', $html->fresh()->content['html']);

        $this->travel(5)->seconds();
        $before = $page->fresh()->updated_at;
        $gateway->call('apply', ['proposal_id' => 'approved', 'external_ref' => $prepared['external_ref']]);
        $this->assertStringContainsString('costs <strong>€9</strong> a month.</p><form action="/join">', $html->fresh()->content['html']);
        $this->assertSame('What does it cost?', $faq->fresh()->content['items'][1]['title']);
        $this->assertSame('Start', $cta->fresh()->content['heading']);
        $this->assertTrue($page->fresh()->updated_at->gt($before));
        $this->get('/hosting')->assertOk()->assertSee('a month.');

        // A later title change that is undone leaves this one undoable.
        $title = $gateway->call('propose', ['capability' => 'content.update', 'target_external_id' => 'page:'.$page->id, 'payload' => ['title' => 'Managed'], 'rationale' => 'r', 'idempotency_key' => 'title-1']);
        $again = $propose($in('Fast hosting', 'Quick hosting'), 'words-2');
        $this->travel(5)->seconds();
        $gateway->call('apply', ['proposal_id' => 'approved', 'external_ref' => $again['external_ref']]);
        $this->travel(5)->seconds();
        $gateway->call('revert', ['proposal_id' => 'approved', 'external_ref' => $again['external_ref']]);
        $this->travel(5)->seconds();
        $gateway->call('revert', ['proposal_id' => 'approved', 'external_ref' => $prepared['external_ref']]);
        $this->assertStringContainsString('<p>We host it.</p>', $html->fresh()->content['html']);
        $this->assertCount(1, $faq->fresh()->content['items']);

        // Edited in the page builder since it was prepared: refused.
        $cta->update(['content' => ['heading' => 'Begin', 'primary_button_url' => '/join']]);
        try {
            $gateway->call('apply', ['proposal_id' => 'approved', 'external_ref' => $title['external_ref']]);
            $this->fail('Expected 409');
        } catch (HttpException $e) {
            $this->assertSame(409, $e->getStatusCode());
        }
    }

    public function test_an_article_is_reported_at_the_address_it_is_served_from(): void
    {
        // Articles are public at /posts/{slug}; reporting /{slug} sent clients to a 404.
        $article = Content::create(['title' => 'Served', 'slug' => 'served-here', 'content' => '{"blocks":[]}', 'status' => 'published']);
        $data = app(VelaMcpGateway::class)->call('content.get', ['external_id' => 'article:'.$article->id])['data'];

        $this->assertSame(url('/posts/served-here'), $data['url']);
        $this->assertSame('/posts/served-here', $data['path']);
    }

    public function test_public_discovery_names_the_native_current_protocol_endpoint(): void
    {
        $this->getJson('/.well-known/mcp')
            ->assertOk()
            ->assertJsonPath('mcp_version', '2026-07-28')
            ->assertJsonPath('endpoint', 'http://localhost/api/mcp')
            ->assertJsonPath('auth.type', 'bearer');
    }

    public function test_update_is_prepared_without_mutation_then_applied_and_reverted(): void
    {
        $article = Content::create(['title' => 'Original', 'slug' => 'original', 'content' => '{"blocks":[]}', 'status' => 'published']);
        $gateway = app(VelaMcpGateway::class);

        $prepared = $gateway->call('propose', [
            'capability' => 'content.update', 'target_external_id' => 'article:'.$article->id,
            'payload' => ['title' => 'Changed'], 'rationale' => 'Improve title', 'idempotency_key' => 'update-1',
        ]);
        $replayed = $gateway->call('propose', [
            'capability' => 'content.update', 'target_external_id' => 'article:'.$article->id,
            'payload' => ['title' => 'Changed'], 'rationale' => 'Improve title', 'idempotency_key' => 'update-1',
        ]);

        $this->assertSame('Original', $article->fresh()->title);
        $this->assertSame($prepared, $replayed);
        $applied = $gateway->call('apply', ['proposal_id' => 'approved', 'external_ref' => $prepared['external_ref']]);
        $this->assertSame('Changed', $article->fresh()->title);
        $this->assertSame('applied', $applied['receipt']['status']);

        $reverted = $gateway->call('revert', ['proposal_id' => 'approved', 'external_ref' => $prepared['external_ref']]);
        $this->assertSame('Original', $article->fresh()->title);
        $this->assertSame('reverted', $reverted['receipt']['status']);
    }

    public function test_an_earlier_change_can_be_undone_after_a_later_change_to_the_same_resource_is_undone(): void
    {
        $article = Content::create(['title' => 'Original', 'slug' => 'original', 'content' => '{"blocks":[]}', 'status' => 'published']);
        $gateway = app(VelaMcpGateway::class);
        $first = $gateway->call('propose', ['capability' => 'content.update', 'target_external_id' => 'article:'.$article->id,
            'payload' => ['title' => 'First'], 'rationale' => 'First wording', 'idempotency_key' => 'chain-1']);
        $gateway->call('apply', ['proposal_id' => 'approved', 'external_ref' => $first['external_ref']]);
        $this->travel(5)->seconds();
        $second = $gateway->call('propose', ['capability' => 'content.update', 'target_external_id' => 'article:'.$article->id,
            'payload' => ['title' => 'Second'], 'rationale' => 'Second wording', 'idempotency_key' => 'chain-2']);
        $gateway->call('apply', ['proposal_id' => 'approved', 'external_ref' => $second['external_ref']]);
        $this->travel(5)->seconds();
        $gateway->call('revert', ['proposal_id' => 'approved', 'external_ref' => $second['external_ref']]);
        $this->travel(5)->seconds();
        // MySQL's JSON column hands the snapshot back with its keys in a different order.
        $stored = \VelaBuild\Core\Models\VelaMcpProposal::where('uuid', $first['external_ref'])->firstOrFail();
        $stored->update(['after_snapshot' => array_reverse($stored->after_snapshot, true)]);

        $reverted = $gateway->call('revert', ['proposal_id' => 'approved', 'external_ref' => $first['external_ref']]);

        $this->assertSame('reverted', $reverted['receipt']['status']);
        $this->assertSame('Original', $article->fresh()->title);
    }

    public function test_stale_source_refuses_apply(): void
    {
        $article = Content::create(['title' => 'Original', 'slug' => 'original', 'content' => '{}', 'status' => 'draft']);
        $gateway = app(VelaMcpGateway::class);
        $prepared = $gateway->call('propose', ['capability' => 'content.update', 'target_external_id' => 'article:'.$article->id, 'payload' => ['title' => 'Proposed'], 'rationale' => 'Test', 'idempotency_key' => 'stale-1']);
        $article->update(['title' => 'External edit']);

        $this->expectException(HttpException::class);
        $gateway->call('apply', ['proposal_id' => 'approved', 'external_ref' => $prepared['external_ref']]);
    }

    public function test_create_and_delete_round_trip(): void
    {
        $gateway = app(VelaMcpGateway::class);
        $create = $gateway->call('propose', ['capability' => 'content.create', 'payload' => ['type' => 'article', 'title' => 'Created', 'slug' => 'created', 'content' => '{}'], 'rationale' => 'New article', 'idempotency_key' => 'create-1']);
        $applied = $gateway->call('apply', ['proposal_id' => 'approved', 'external_ref' => $create['external_ref']]);
        $article = Content::where('slug', 'created')->firstOrFail();
        $gateway->call('revert', ['proposal_id' => 'approved', 'external_ref' => $create['external_ref']]);
        $this->assertSoftDeleted($article);

        $deletable = Content::create(['title' => 'Delete me', 'slug' => 'delete-me', 'content' => '{}', 'status' => 'draft']);
        $delete = $gateway->call('propose', ['capability' => 'content.delete', 'target_external_id' => 'article:'.$deletable->id, 'payload' => [], 'rationale' => 'Remove', 'idempotency_key' => 'delete-1']);
        $gateway->call('apply', ['proposal_id' => 'approved', 'external_ref' => $delete['external_ref']]);
        $this->assertSoftDeleted($deletable);
        $gateway->call('revert', ['proposal_id' => 'approved', 'external_ref' => $delete['external_ref']]);
        $this->assertNotNull($deletable->fresh());
    }

    public function test_analytics_container_is_prepared_without_mutation_then_applied_and_reverted(): void
    {
        $gateway = app(VelaMcpGateway::class);
        $prepared = $gateway->call('propose', [
            'capability' => 'scripts.update',
            'payload' => ['provider' => 'ga4', 'container_id' => 'G-ABCD1234'],
            'rationale' => 'Install the configured analytics tag',
            'idempotency_key' => 'scripts-1',
        ]);

        $this->assertNull(VelaConfig::where('key', 'tool_ga_measurement_id')->value('value'));
        $gateway->call('apply', ['proposal_id' => 'approved', 'external_ref' => $prepared['external_ref']]);
        $this->assertSame('G-ABCD1234', VelaConfig::where('key', 'tool_ga_measurement_id')->value('value'));
        $this->assertNull(VelaConfig::where('key', 'tool_gtm_container_id')->value('value'));

        $gateway->call('revert', ['proposal_id' => 'approved', 'external_ref' => $prepared['external_ref']]);
        $this->assertNull(VelaConfig::where('key', 'tool_ga_measurement_id')->value('value'));
    }

    public function test_article_taxonomies_apply_existing_categories_and_revert(): void
    {
        $first = Category::create(['name' => 'First']);
        $second = Category::create(['name' => 'Second']);
        $article = Content::create(['title' => 'Article', 'slug' => 'article', 'content' => '{}', 'status' => 'draft']);
        $article->categories()->sync([$first->id]);
        $gateway = app(VelaMcpGateway::class);
        $prepared = $gateway->call('propose', [
            'capability' => 'content.update', 'target_external_id' => 'article:'.$article->id,
            'payload' => ['taxonomies' => ['category' => ['second']]], 'rationale' => 'Correct category', 'idempotency_key' => 'taxonomy-1',
        ]);

        $this->assertSame(['First'], $article->fresh()->categories()->pluck('name')->all());
        $gateway->call('apply', ['proposal_id' => 'approved', 'external_ref' => $prepared['external_ref']]);
        $this->assertSame(['Second'], $article->fresh()->categories()->pluck('name')->all());
        $gateway->call('revert', ['proposal_id' => 'approved', 'external_ref' => $prepared['external_ref']]);
        $this->assertSame(['First'], $article->fresh()->categories()->pluck('name')->all());
    }

    public function test_navigation_is_prepared_applied_and_reverted_as_same_site_paths(): void
    {
        $menu = Menu::create(['slot' => 'primary', 'label' => 'Primary']);
        $menu->items()->create(['order_column' => 0, 'type' => 'url', 'label' => 'Home', 'url' => '/', 'target' => '_self']);
        $gateway = app(VelaMcpGateway::class);
        $prepared = $gateway->call('propose', [
            'capability' => 'nav.update',
            'payload' => ['menus' => ['primary' => [['label' => 'About', 'path' => '/about']]]],
            'rationale' => 'Clarify primary navigation', 'idempotency_key' => 'nav-1',
        ]);

        $this->assertSame('Home', $menu->fresh()->items()->first()->label);
        $gateway->call('apply', ['proposal_id' => 'approved', 'external_ref' => $prepared['external_ref']]);
        $this->assertSame('About', $menu->fresh()->items()->first()->label);
        $gateway->call('revert', ['proposal_id' => 'approved', 'external_ref' => $prepared['external_ref']]);
        $this->assertSame('Home', $menu->fresh()->items()->first()->label);
    }

    public function test_a_new_article_gets_the_featured_picture_published_with_it(): void
    {
        // Gemma publishes an article's hero picture as its featured image: Vela shows it on
        // /posts and above the article, so it is not repeated in the text.
        $attached = [];
        $this->app->instance(\VelaBuild\Core\Mcp\FeaturedImage::class, new class($attached) extends \VelaBuild\Core\Mcp\FeaturedImage
        {
            public function __construct(private array &$attached) {}

            public function attach(Content $article, string $url): void
            {
                $this->attached[] = [$article->slug, $url];
            }
        });
        $gateway = app(VelaMcpGateway::class);
        $create = collect($gateway->call('site.describe', [])['capabilities'])->firstWhere('key', 'content.create');
        $payload = ['title' => 'Rainy season', 'body' => 'Ride slower in the wet.', 'featured_image_url' => 'https://media.example/content/1/hero.jpg'];
        $prepared = $gateway->call('propose', ['capability' => 'content.create', 'target_url' => 'http://localhost/posts/rainy-season',
            'payload' => $payload, 'rationale' => 'Publish', 'idempotency_key' => 'featured-1']);

        $this->assertTrue($create['constraints']['featured_image']);
        $this->assertSame(['path' => '/posts/rainy-season'] + $payload, $prepared['diff']['operations'][0]['after']);
        $this->assertSame([], $attached);

        $gateway->call('apply', ['proposal_id' => 'approved', 'external_ref' => $prepared['external_ref']]);

        $this->assertSame([['rainy-season', 'https://media.example/content/1/hero.jpg']], $attached);
        $this->assertStringNotContainsString('hero.jpg', Content::where('slug', 'rainy-season')->value('content'));
    }

    public function test_a_featured_picture_must_be_an_https_address_and_a_failed_download_does_not_stop_the_article(): void
    {
        try {
            app(VelaMcpGateway::class)->call('propose', ['capability' => 'content.create', 'target_url' => 'http://localhost/posts/plain',
                'payload' => ['title' => 'Plain', 'body' => 'Text', 'featured_image_url' => 'http://media.example/a.jpg'], 'rationale' => 'r', 'idempotency_key' => 'featured-2']);
            $this->fail('An http picture address should be refused.');
        } catch (HttpException $e) {
            $this->assertSame(422, $e->getStatusCode());
        }

        $article = Content::create(['title' => 'Unreachable', 'slug' => 'unreachable', 'content' => '{"blocks":[]}', 'status' => 'published']);
        (new \VelaBuild\Core\Mcp\FeaturedImage)->attach($article, 'https://127.0.0.1:1/missing.jpg');

        $this->assertNull($article->fresh()->main_image);
    }
}

