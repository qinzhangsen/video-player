/*
 * Copyright (C) 2016 Bilibili. All Rights Reserved.
 *
 * @author zheng qian <xqq@xqq.im>
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

export class RuntimeException extends Error {

    constructor(message: string) {
        super(message);
        this.name = 'RuntimeException';
    }
}

export class IllegalStateException extends RuntimeException {

    constructor(message: string) {
        super(message);
        this.name = 'IllegalStateException';
    }

}

export class InvalidArgumentException extends RuntimeException {

    constructor(message: string) {
        super(message);
        this.name = 'InvalidArgumentException';
    }

}

export class NotImplementedException extends RuntimeException {

    constructor(message: string) {
        super(message);
        this.name = 'NotImplementedException';
    }

}
