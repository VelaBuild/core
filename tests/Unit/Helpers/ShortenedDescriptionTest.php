<?php

namespace VelaBuild\Core\Tests\Unit\Helpers;

use PHPUnit\Framework\TestCase;
use VelaBuild\Core\Helpers\MetaTagsHelper;

class ShortenedDescriptionTest extends TestCase
{
    public function test_a_description_never_stops_inside_a_word(): void
    {
        $whole = 'Three routes link Pattaya and Rayong: '.str_repeat('road ', 25).'end.';
        $this->assertSame(167, mb_strlen($whole));
        $this->assertSame($whole, MetaTagsHelper::shortened($whole));
        $this->assertSame('Quoting software prices an enquiry from the rules you set, then shows the price on…',
            MetaTagsHelper::shortened('Quoting software prices an enquiry from the rules you set, then shows the price on scr...'));
        $this->assertSame('The naval peninsula running down to Samae San…', MetaTagsHelper::shortened('The naval peninsula running down to Samae San, and....'));
        $first = 'This first sentence is long enough to stand on its own as a description.';
        $this->assertSame($first, MetaTagsHelper::shortened($first.' Another one '.str_repeat('goes on ', 30)));
        $cut = MetaTagsHelper::shortened(str_repeat('ภาษาไทยrest ', 40));
        $this->assertLessThanOrEqual(171, mb_strlen($cut));
        $this->assertStringEndsWith('rest…', $cut);
    }
}
