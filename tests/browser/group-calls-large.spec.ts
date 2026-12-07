import {groupCallBody,groupCallSizes,groupCallTitle} from './group-calls-helper';
import {test} from '@playwright/test';

for(const count of groupCallSizes().filter(count=>count>=10))test(groupCallTitle(count),groupCallBody(count));
