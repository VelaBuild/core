<?php

namespace VelaBuild\Core\Tests\Feature;

use VelaBuild\Core\Models\Page;
use VelaBuild\Core\Models\PageBlock;
use VelaBuild\Core\Models\PageRow;
use VelaBuild\Core\Tests\TestCase;

class ContentImportTest extends TestCase
{
    protected string $tempPath;

    protected function setUp(): void
    {
        parent::setUp();
        $this->tempPath = sys_get_temp_dir() . '/vela-import-test-' . uniqid();
        config(['vela.static.path' => $this->tempPath]);

        // Clear daily cache key so imports always run
        \Illuminate\Support\Facades\Cache::forget('import-content-ran:' . now()->toDateString());
    }

    protected function tearDown(): void
    {
        $path = $this->tempPath;
        if (is_dir($path)) {
            $files = new \RecursiveIteratorIterator(
                new \RecursiveDirectoryIterator($path, \FilesystemIterator::SKIP_DOTS),
                \RecursiveIteratorIterator::CHILD_FIRST
            );
            foreach ($files as $file) {
                $file->isDir() ? rmdir($file->getRealPath()) : unlink($file->getRealPath());
            }
            rmdir($path);
        }

        // Clear daily cache key after test
        \Illuminate\Support\Facades\Cache::forget('import-content-ran:' . now()->toDateString());

        parent::tearDown();
    }

    private function writeConfigJson(string $slug, array $data): void
    {
        $dir = $this->tempPath . '/pages/' . $slug;
        if (!is_dir($dir)) {
            mkdir($dir, 0755, true);
        }
        file_put_contents($dir . '/config.json', json_encode($data));
    }

    public function test_import_creates_page_from_config(): void
    {
        $slug = 'test-import-' . uniqid();
        $title = 'Test Import Page';

        $this->writeConfigJson($slug, [
            'type'             => 'page',
            'title'            => $title,
            'slug'             => $slug,
            'locale'           => 'en',
            'status'           => 'published',
            'meta_title'       => 'Test Meta',
            'meta_description' => 'Test Description',
            'custom_css'       => null,
            'custom_js'        => null,
            'order_column'     => 0,
            'parent_id'        => null,
            'rows'             => [],
            'last_modified'    => now()->toISOString(),
        ]);

        $this->artisan('vela:import-content');

        $page = Page::where('slug', $slug)->first();
        $this->assertNotNull($page);
        $this->assertEquals($title, $page->title);
        $this->assertEquals($slug, $page->slug);
    }

    public function test_import_skips_older_config(): void
    {
        $page = Page::factory()->create(['status' => 'published']);
        $originalTitle = $page->title;

        $this->writeConfigJson($page->slug, [
            'type'          => 'page',
            'title'         => 'Should Not Update',
            'slug'          => $page->slug,
            'locale'        => 'en',
            'status'        => 'published',
            'rows'          => [],
            // Use a timestamp older than DB record
            'last_modified' => now()->subYear()->toISOString(),
        ]);

        $this->artisan('vela:import-content');

        $page->refresh();
        $this->assertEquals($originalTitle, $page->title);
    }

    public function test_import_updates_when_config_newer(): void
    {
        $page = Page::factory()->create(['status' => 'published']);
        $page->forceFill(['updated_at' => now()->subYear()])->save();

        $newTitle = 'Updated Title ' . uniqid();

        $this->writeConfigJson($page->slug, [
            'type'          => 'page',
            'title'         => $newTitle,
            'slug'          => $page->slug,
            'locale'        => 'en',
            'status'        => 'published',
            'rows'          => [],
            // Use a timestamp newer than DB record
            'last_modified' => now()->toISOString(),
        ]);

        $this->artisan('vela:import-content');

        $page->refresh();
        $this->assertEquals($newTitle, $page->title);
    }

    public function test_a_page_keeps_its_widths_and_colours_through_its_file(): void
    {
        $page = Page::factory()->create(['status' => 'published', 'locale' => 'en']);
        $row = PageRow::create(['page_id' => $page->id, 'name' => 'Hero', 'order_column' => 0, 'width' => 'full', 'padding' => '40px', 'background_color' => '#112233']);
        PageBlock::create(['page_row_id' => $row->id, 'column_index' => 0, 'column_width' => 12, 'order_column' => 0, 'type' => 'html', 'content' => ['html' => '<p>Hi</p>'], 'text_color' => '#ffffff']);
        $file = $this->tempPath . '/pages/' . $page->slug . '/config.json';
        $import = function (array $config) use ($page, $file) {
            file_put_contents($file, json_encode(['last_modified' => now()->addDay()->toISOString()] + $config));
            \Illuminate\Support\Facades\Cache::forget('import-content-ran:' . now()->toDateString());
            $this->artisan('vela:import-content');
            $row = $page->rows()->with('blocks')->sole();

            return [$row->width, $row->padding, $row->background_color, $row->blocks->sole()->text_color];
        };

        app(\VelaBuild\Core\Services\StaticSiteGenerator::class)->writeConfigJson($page->fresh());
        $config = json_decode(file_get_contents($file), true);
        $this->assertSame(['full', '40px', '#112233', '#ffffff'], $import($config));

        // A file from before they were written says nothing about them.
        $older = $config;
        unset($older['rows'][0]['width'], $older['rows'][0]['padding'], $older['rows'][0]['background_color'], $older['rows'][0]['blocks'][0]['text_color']);
        $this->assertSame(['full', '40px', '#112233', '#ffffff'], $import($older));

        // One that lists them has the last word.
        unset($config['rows'][0]['padding'], $config['rows'][0]['blocks'][0]['text_color']);
        $this->assertSame(['full', null, '#112233', null], $import(['rows' => [['width' => 'full'] + $config['rows'][0]]] + $config));
    }
}
