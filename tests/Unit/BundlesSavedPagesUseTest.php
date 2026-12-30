<?php

namespace VelaBuild\Core\Tests\Unit;

use Illuminate\Support\Facades\File;
use VelaBuild\Core\Services\AssetBundler;
use VelaBuild\Core\Tests\PackageTestCase;

class BundlesSavedPagesUseTest extends PackageTestCase
{
    private string $dir;

    protected function setUp(): void
    {
        parent::setUp();
        $this->dir = sys_get_temp_dir() . '/vela-bundles-' . uniqid();
        File::makeDirectory($this->dir . '/bundles', 0775, true);
        File::makeDirectory($this->dir . '/static/pages/cms', 0775, true);
        File::put($this->dir . '/site.css', 'a{color:red}');
        config([
            'vela.assets.output_dir' => $this->dir . '/bundles',
            'vela.assets.manifest' => $this->dir . '/bundles/manifest.json',
            'vela.assets.bundles' => ['site' => ['css' => [$this->dir . '/site.css']]],
            'vela.static.path' => $this->dir . '/static',
        ]);
        foreach (['aaaaaaaaaaaa', 'bbbbbbbbbbbb', 'cccccccccccc', 'dddddddddddd', 'eeeeeeeeeeee'] as $age => $hash) {
            File::put($this->dir . "/bundles/site-{$hash}.css", 'a{}');
            touch($this->dir . "/bundles/site-{$hash}.css", time() - 1000 + $age);
        }
    }

    protected function tearDown(): void
    {
        File::deleteDirectory($this->dir);
        parent::tearDown();
    }

    public function test_a_style_file_a_saved_page_links_to_is_kept(): void
    {
        File::put($this->dir . '/static/pages/cms/index.html', '<link rel="stylesheet" href="/vendor/vela/bundles/site-aaaaaaaaaaaa.css">');

        app(AssetBundler::class)->build();

        $this->assertFileExists($this->dir . '/bundles/site-aaaaaaaaaaaa.css');
        $this->assertFileDoesNotExist($this->dir . '/bundles/site-bbbbbbbbbbbb.css');
        $this->assertFileDoesNotExist($this->dir . '/bundles/site-cccccccccccc.css');
    }

    public function test_old_files_no_page_uses_still_go(): void
    {
        app(AssetBundler::class)->build();

        $this->assertCount(3, glob($this->dir . '/bundles/site-*.css'));
    }
}
