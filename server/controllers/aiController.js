import OpenAI from "openai";
import sql from "../configs/db.js";
import { clerkClient } from "@clerk/express";
import axios from "axios";
import {v2 as cloudinary} from 'cloudinary';
import FormData from 'form-data';
import fs from 'fs'
import pdf from 'pdf-parse/lib/pdf-parse.js'

// Initialize AI provider clients. Prefer Gemini if GEMINI_API_KEY present.
const GEMINI_CLIENT = process.env.GEMINI_API_KEY ? new OpenAI({
    apiKey: process.env.GEMINI_API_KEY,
    baseURL: "https://generativelanguage.googleapis.com/v1beta/openai/"
}) : null;

const OPENAI_CLIENT = process.env.OPENAI_API_KEY ? new OpenAI({
    apiKey: process.env.OPENAI_API_KEY
}) : null;

// Primary client used by default (prefer Gemini if available)
const AI = GEMINI_CLIENT || OPENAI_CLIENT;

// Helper: call the AI with retries on 429 (rate limit) using exponential backoff
async function callAIWithRetry(params, maxRetries = 5) {
    // Try the primary client first (AI). If it fails with rate-limit or empty response,
    // automatically attempt fallback to OPENAI_CLIENT when available.
    let attempt = 0;
    let lastError = null;

    // Helper to perform a single request on a given client
    const doRequest = async (client, requestParams) => {
        return await client.chat.completions.create(requestParams);
    };

    // Keep track of which client we're using for logs
    const primaryName = GEMINI_CLIENT ? 'Gemini' : (OPENAI_CLIENT ? 'OpenAI' : 'Primary');

    while (attempt < maxRetries) {
        attempt++;
        try {
            const client = AI; // primary
            console.log(`Calling ${primaryName} (attempt ${attempt})`);
            const result = await doRequest(client, params);
            return result;
        } catch (err) {
            lastError = err;
            const status = err?.response?.status || err?.status || null;
            const respData = err?.response?.data || null;
            console.error(`${primaryName} request failed (attempt ${attempt}):`, { status, message: err?.message, responseData: respData });

            // If rate limited or no body, retry with exponential backoff before fallback
            if ((status === 429 || (err && /rate/i.test(err?.message || '')) || !respData) && attempt < maxRetries) {
                const wait = Math.min(Math.pow(2, attempt) * 1000, 10000);
                console.log(`Will retry primary in ${wait}ms (attempt ${attempt})`);
                await new Promise((r) => setTimeout(r, wait));
                continue;
            }

            // If primary failed and we have an OpenAI fallback configured and it isn't the same client, try it once
            if (OPENAI_CLIENT && AI !== OPENAI_CLIENT) {
                try {
                    const fallbackModel = process.env.OPENAI_FALLBACK_MODEL || params.model || 'gpt-4o-mini';
                    const fallbackParams = { ...params, model: fallbackModel };
                    console.log('Attempting fallback to OpenAI client with model', fallbackModel);
                    const fallbackResult = await doRequest(OPENAI_CLIENT, fallbackParams);
                    return fallbackResult;
                } catch (fallbackErr) {
                    const fStatus = fallbackErr?.response?.status || fallbackErr?.status || null;
                    const fRespData = fallbackErr?.response?.data || null;
                    console.error('OpenAI fallback failed:', { status: fStatus, message: fallbackErr?.message, responseData: fRespData });
                    fallbackErr._debug = { status: fStatus, responseData: fRespData };
                    lastError = fallbackErr;
                }
            }

            // If we reach here, break out and throw the last error
            break;
        }
    }

    // Attach debug info and throw
    if (lastError) {
        const status = lastError?._debug?.status || lastError?.response?.status || null;
        const respData = lastError?._debug?.responseData || lastError?.response?.data || null;
        lastError._debug = { status, responseData: respData };
        throw lastError;
    }

    throw new Error('AI request failed without specific error');
}


export const  generateBlogTitle = async (req,res)=>{
    try {
         const {userId} = await req.auth();
         const{prompt} = req.body;
         const plan = req.plan;
         const free_usage =req.free_usage;

         if(plan !== 'premium' && free_usage >= 10){
            return res.json({success:false,message:'Limit Reached.Upgrade to continue.'})
         }
        const response = await callAIWithRetry({
            model: "gemini-2.0-flash",
            messages: [{role: "user",content: prompt,}],
            temperature:0.7,
            max_tokens:100,
        });
        const content = response.choices[0].message.content
        await sql`INSERT INTO creations (user_id,prompt,content,type)
        VALUES (${userId}, ${prompt}, ${content}, 'blog-title')`;

        if(plan !== 'premium'){
            await clerkClient.users.updateUserMetadata(userId,{
                privateMetadata:{
                    free_usage: free_usage+1
                }
            })
        }

        res.json({success:true,content})

    } catch (error) {
        console.error('Generate BlogTitle error:', error.message)
        res.json({success:false,message:error.message})
    }
}

export const  generateArticle = async (req,res)=>{
    try {
         const {userId} = await req.auth();
         const{prompt,length} = req.body;
         const plan = req.plan;
         const free_usage =req.free_usage;

         if(plan !== 'premium' && free_usage >= 10){
            return res.json({success:false,message:'Limit Reached.Upgrade to continue.'})
         }
         const response = await callAIWithRetry({
            model: "gemini-2.0-flash",
            messages: [{
                    role: "user",
                    content: prompt,
                },
            ],
            temperature:0.7,
            max_tokens:length,
        });
        const content = response.choices[0].message.content
        await sql`INSERT INTO creations (user_id,prompt,content,type)
        VALUES (${userId}, ${prompt}, ${content}, 'article')`;

        if(plan !== 'premium'){
            await clerkClient.users.updateUserMetadata(userId,{
                privateMetadata:{
                    free_usage: free_usage+1
                }
            })
        }

        res.json({success:true,content})

    } catch (error) {
        const status = error?._debug?.status || error?.response?.status || null;
        const respData = error?._debug?.responseData || error?.response?.data || null;
        console.error('Generate article error:', { message: error?.message, stack: error?.stack, status, responseData: respData });
        res.status(status || 500).json({ success: false, message: error?.message || 'Unknown error', status, details: respData });
    }
}

export const  generateImage = async (req,res)=>{
    try {
         const {userId} = await req.auth();
         const{prompt,publish} = req.body;
         const plan = req.plan;
        

         if(plan !== 'premium'){
            return res.json({success:false,message:'This Feature is only available for premium subscriptions'})
         }
         const formData = new FormData()
         formData.append('prompt', prompt)
         const {data} = await axios.post("https://clipdrop-api.co/text-to-image/v1",formData,{
            headers:{'x-api-key':process.env.CLIPDROP_API_KEY},
            responseType:"arraybuffer"
         })
         const base64Image = `data:image/png;base64,${Buffer.from(data,'binary').toString('base64')}`;
         const {secure_url}= await cloudinary.uploader.upload(base64Image)

         
        await sql`INSERT INTO creations (user_id,prompt,content,type,publish)
        VALUES (${userId}, ${prompt}, ${secure_url}, 'image',${publish ?? false})`;

        

        res.json({success:true,content:secure_url})

    } catch (error) {
        console.error( error.message)
        res.json({success:false,message:error.message})
    }
}

export const  removeImageBackground = async (req,res)=>{
    try {
         const {userId} = await req.auth();
         const image = req.file;
         const plan = req.plan;
        

         if(plan !== 'premium'){
            return res.json({success:false,message:'This Feature is only available for premium subscriptions'})
         }
         
         const {secure_url}= await cloudinary.uploader.upload(image.path,{
            transformation:[
                {
                    effect:'background_removal'
                }
            ]
         })

         
        await sql`INSERT INTO creations (user_id,prompt,content,type,publish)
        VALUES (${userId}, 'Remove background from image', ${secure_url}, 'image', true)`;

        

        res.json({success:true,content:secure_url})

    } catch (error) {
        console.error( error.message)
        res.json({success:false,message:error.message})
    }
}

export const  removeImageObject = async (req,res)=>{
    try {
         const {userId} = await req.auth();
         const {object} = await req.body;
         const image = req.file;
         const plan = req.plan;
        

         if(plan !== 'premium'){
            return res.json({success:false,message:'This Feature is only available for premium subscriptions'})
         }
         
         const {public_id}= await cloudinary.uploader.upload(image.path)
           const imageUrl = cloudinary.url(public_id,{
            transformation:[{effect:`gen_remove:${object}`}],
            resource_type: 'image'
           })
         
        await sql`INSERT INTO creations (user_id,prompt,content,type)
        VALUES (${userId}, ${`Removed ${object} from image`}, ${imageUrl}, 'image')`;

        

        res.json({success:true,content:imageUrl})

    } catch (error) {
        console.error( error.message)
        res.json({success:false,message:error.message})
    }
}



export const  resumeReview = async (req,res)=>{
    try {
         const {userId} = await req.auth();
         
         const resume = req.file;
         const plan = req.plan;
        

         if(plan !== 'premium'){
            return res.json({success:false,message:'This Feature is only available for premium subscriptions'})
         }
         
         if(resume.size > 5*1024*1024){
            return res.json({success:false,message:'Resume file size exceeds allowed size (5MB).'})
         }
         const dataBuffer = fs.readFileSync(resume.path)
         const pdfData = await pdf(dataBuffer)

         const prompt = `Review the following resume and provide constructive feedback on its strengths, weaknesses, and areas for improvement. ResumeContent: \n\n${pdfData.text}`


         const response = await callAIWithRetry({
            model: "gemini-2.0-flash",
            messages: [{role: "user",content: prompt,}],
            temperature:0.7,
            max_tokens:1000,
        });
        const content = response.choices[0].message.content
         
        await sql`INSERT INTO creations (user_id,prompt,content,type)
        VALUES (${userId}, 'Review the uploaded resume', ${content}, 'resume-review')`;

        

        res.json({success:true,content})

    } catch (error) {
        console.error( error.message)
        res.json({success:false,message:error.message})
    }
}



