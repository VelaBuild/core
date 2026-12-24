<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

/** The schema.org objects a page publishes beside its visible content, such as the business's address. */
return new class extends Migration
{
    public function up(): void
    {
        if (!Schema::hasTable('vela_pages') || Schema::hasColumn('vela_pages', 'structured_data')) {
            return;
        }

        Schema::table('vela_pages', function (Blueprint $table) {
            $table->json('structured_data')->nullable();
        });
    }

    public function down(): void
    {
        if (Schema::hasTable('vela_pages') && Schema::hasColumn('vela_pages', 'structured_data')) {
            Schema::table('vela_pages', function (Blueprint $table) {
                $table->dropColumn('structured_data');
            });
        }
    }
};
